package calcite.probe;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Minimal, zero-dependency JVM classfile prefix patcher (Java 8–25 classfile versions).
 *
 * <p>Appends constant-pool entries at the end of the pool so no existing index changes, prepends a 4-byte-aligned
 * bytecode sequence (4, 8 or 12 bytes) to matched methods so {@code tableswitch}/{@code lookupswitch} alignment is
 * preserved verbatim, and updates {@code max_stack}, {@code exception_table}, {@code LineNumberTable},
 * {@code LocalVariableTable}, {@code LocalVariableTypeTable} and {@code StackMapTable} per JVMS §4.7.</p>
 */
final class BytecodePatcher {

    /** Verification type tags for {@code StackMapTable} (JVMS §4.7.4). */
    private static final int ITEM_INTEGER = 1;
    private static final int ITEM_DOUBLE = 3;
    private static final int ITEM_LONG = 4;

    enum Kind {
        /** {@code HookBridge.method()V} (4 bytes, branchless). */
        VOID_ZERO_ARGS(4, 0, -1),
        /** {@code arg0 = HookBridge.method(arg0)} for a static method taking a double. */
        STATIC_DOUBLE_ARG(8, 2, -1),
        /** {@code HookBridge.method(this)V} (4 bytes, branchless). */
        VOID_THIS(4, 1, -1),
        /** {@code HookBridge.method(this, boolean arg1)V} (8 bytes, branchless). */
        VOID_THIS_BOOL(8, 2, -1),
        /** {@code int r = HookBridge.method(this, long arg1, boolean arg3); if (r >= 0) return r;} (12 bytes). */
        INT_ADVANCE_2(12, 4, ITEM_INTEGER),
        /** {@code int r = HookBridge.method(this, long arg1, true); if (r >= 0) return r;} (12 bytes). */
        INT_ADVANCE_1(12, 4, ITEM_INTEGER),
        /** {@code long r = HookBridge.method(); if (r >= 0) return r;} (12 bytes). */
        LONG_RETURN_NON_NEG(12, 6, ITEM_LONG),
        /** {@code double r = HookBridge.method(); if (r >= 0.0) return r;} (12 bytes). */
        DOUBLE_RETURN_NON_NEG(12, 6, ITEM_DOUBLE);

        final int delta;
        final int requiredStack;
        /** Non-negative verification type tag at branch target offset 11, or -1 when branchless. */
        final int branchStackTag;

        Kind(int delta, int requiredStack, int branchStackTag) {
            this.delta = delta;
            this.requiredStack = requiredStack;
            this.branchStackTag = branchStackTag;
        }
    }

    static final class PatchSpec {
        final String methodName;
        /** Exact JVM descriptor, or null to match by name + return suffix. */
        final String methodDesc;
        /** Optional descriptor suffix when {@code methodDesc} is null (e.g. ")V"). */
        final String descSuffix;
        final String bridgeOwner;
        final String bridgeMethod;
        final String bridgeDesc;
        final Kind kind;

        PatchSpec(String methodName, String methodDesc, String descSuffix,
                  String bridgeOwner, String bridgeMethod, String bridgeDesc, Kind kind) {
            this.methodName = methodName;
            this.methodDesc = methodDesc;
            this.descSuffix = descSuffix;
            this.bridgeOwner = bridgeOwner;
            this.bridgeMethod = bridgeMethod;
            this.bridgeDesc = bridgeDesc;
            this.kind = kind;
        }

        boolean matches(String name, String desc) {
            if (!methodName.equals(name)) {
                return false;
            }
            if (methodDesc != null) {
                return methodDesc.equals(desc);
            }
            return descSuffix == null || desc.endsWith(descSuffix);
        }
    }

    private BytecodePatcher() {
    }

    /**
     * Patches every method in {@code classBytes} matching one of {@code specs}. Returns {@code null} when no method
     * matched (leaving the original class unmodified).
     */
    static byte[] patch(byte[] classBytes, List<PatchSpec> specs) throws IOException {
        if (classBytes == null || classBytes.length < 10 || specs == null || specs.isEmpty()) {
            return null;
        }
        int magic = u4(classBytes, 0);
        if (magic != 0xCAFEBABE) {
            return null;
        }
        int minorVersion = u2(classBytes, 4);
        int majorVersion = u2(classBytes, 6);
        int cpCount = u2(classBytes, 8);

        // 1. Parse constant pool to find UTF-8 strings and the exact end offset of the pool.
        Map<Integer, String> utf8ByIndex = new HashMap<Integer, String>();
        int stackMapTableNameIndex = -1;
        int pos = 10;
        for (int i = 1; i < cpCount; i++) {
            int tag = classBytes[pos++] & 0xFF;
            switch (tag) {
                case 1: { // CONSTANT_Utf8
                    int len = u2(classBytes, pos);
                    pos += 2;
                    String s = decodeModifiedUtf8(classBytes, pos, len);
                    utf8ByIndex.put(i, s);
                    if ("StackMapTable".equals(s)) {
                        stackMapTableNameIndex = i;
                    }
                    pos += len;
                    break;
                }
                case 3: // Integer
                case 4: // Float
                case 9: // Fieldref
                case 10: // Methodref
                case 11: // InterfaceMethodref
                case 12: // NameAndType
                case 17: // Dynamic
                case 18: // InvokeDynamic
                    pos += 4;
                    break;
                case 5: // Long
                case 6: // Double
                    pos += 8;
                    i++; // takes two slots
                    break;
                case 7: // Class
                case 8: // String
                case 16: // MethodType
                case 19: // Module
                case 20: // Package
                    pos += 2;
                    break;
                case 15: // MethodHandle
                    pos += 3;
                    break;
                default:
                    throw new IOException("Unsupported constant pool tag " + tag + " at offset " + (pos - 1));
            }
        }
        int cpEnd = pos;

        // 2. Skip access_flags(2), this_class(2), super_class(2), interfaces, fields.
        int headerStart = pos;
        pos += 6;
        int interfacesCount = u2(classBytes, pos);
        pos += 2 + interfacesCount * 2;
        int fieldsCount = u2(classBytes, pos);
        pos += 2;
        for (int i = 0; i < fieldsCount; i++) {
            pos += 6; // access, name, desc
            pos = skipAttributes(classBytes, pos);
        }
        int methodsStart = pos;

        // 3. Scan methods and plan patches.
        int methodsCount = u2(classBytes, pos);
        pos += 2;
        ByteArrayOutputStream appendedCp = new ByteArrayOutputStream();
        DataOutputStream cpOut = new DataOutputStream(appendedCp);
        int[] nextCpIndex = {cpCount};
        Map<String, Integer> addedUtf8 = new HashMap<String, Integer>();
        Map<String, Integer> addedClass = new HashMap<String, Integer>();
        Map<String, Integer> addedMethodRef = new HashMap<String, Integer>();

        ByteArrayOutputStream methodsBuf = new ByteArrayOutputStream();
        DataOutputStream methodsOut = new DataOutputStream(methodsBuf);
        methodsOut.writeShort(methodsCount);

        boolean modified = false;
        for (int i = 0; i < methodsCount; i++) {
            int methodStart = pos;
            int access = u2(classBytes, pos);
            int nameIdx = u2(classBytes, pos + 2);
            int descIdx = u2(classBytes, pos + 4);
            String mName = utf8ByIndex.get(nameIdx);
            String mDesc = utf8ByIndex.get(descIdx);
            pos += 6;
            int attrCount = u2(classBytes, pos);
            pos += 2;

            PatchSpec matched = null;
            if ((access & 0x0500) == 0 && mName != null && mDesc != null) { // not native(0x0100) or abstract(0x0400)
                for (PatchSpec spec : specs) {
                    if (spec.matches(mName, mDesc)) {
                        matched = spec;
                        break;
                    }
                }
            }

            if (matched == null) {
                for (int a = 0; a < attrCount; a++) {
                    int attrLen = u4(classBytes, pos + 2);
                    pos += 6 + attrLen;
                }
                methodsOut.write(classBytes, methodStart, pos - methodStart);
                continue;
            }

            // Copy method header (access, name, desc, attrCount) and transform its Code attribute.
            methodsOut.writeShort(access);
            methodsOut.writeShort(nameIdx);
            methodsOut.writeShort(descIdx);
            methodsOut.writeShort(attrCount);
            for (int a = 0; a < attrCount; a++) {
                int attrNameIdx = u2(classBytes, pos);
                int attrLen = u4(classBytes, pos + 2);
                int attrDataStart = pos + 6;
                String attrName = utf8ByIndex.get(attrNameIdx);
                if ("Code".equals(attrName)) {
                    int methodRef = ensureMethodRef(
                            cpOut, nextCpIndex, addedUtf8, addedClass, addedMethodRef,
                            matched.bridgeOwner, matched.bridgeMethod, matched.bridgeDesc);
                    if (matched.kind.branchStackTag >= 0 && majorVersion >= 50 && stackMapTableNameIndex < 0) {
                        stackMapTableNameIndex = ensureUtf8(cpOut, nextCpIndex, addedUtf8, "StackMapTable");
                    }
                    byte[] patchedCode = patchCodeAttribute(
                            classBytes, attrDataStart, attrLen, matched.kind, methodRef,
                            majorVersion, utf8ByIndex, stackMapTableNameIndex);
                    if (patchedCode != null) {
                        methodsOut.writeShort(attrNameIdx);
                        methodsOut.writeInt(patchedCode.length);
                        methodsOut.write(patchedCode);
                        modified = true;
                    } else {
                        methodsOut.write(classBytes, pos, 6 + attrLen);
                    }
                } else {
                    methodsOut.write(classBytes, pos, 6 + attrLen);
                }
                pos = attrDataStart + attrLen;
            }
        }
        int methodsEnd = pos;

        if (!modified || nextCpIndex[0] > 65535) {
            return null;
        }

        // 4. Reassemble full classfile: magic + version + updated CP + interfaces/fields + patched methods + tail.
        ByteArrayOutputStream out = new ByteArrayOutputStream(classBytes.length + appendedCp.size() + 128);
        DataOutputStream dout = new DataOutputStream(out);
        dout.writeInt(0xCAFEBABE);
        dout.writeShort(minorVersion);
        dout.writeShort(majorVersion);
        dout.writeShort(nextCpIndex[0]);
        dout.write(classBytes, 10, cpEnd - 10);
        dout.write(appendedCp.toByteArray());
        dout.write(classBytes, headerStart, methodsStart - headerStart);
        dout.write(methodsBuf.toByteArray());
        dout.write(classBytes, methodsEnd, classBytes.length - methodsEnd);
        return out.toByteArray();
    }

    private static byte[] patchCodeAttribute(
            byte[] buf, int start, int len, Kind kind, int methodRef,
            int majorVersion, Map<Integer, String> utf8ByIndex, int stackMapTableNameIndex) throws IOException {
        int origMaxStack = u2(buf, start);
        int origMaxLocals = u2(buf, start + 2);
        int origCodeLen = u4(buf, start + 4);
        int delta = kind.delta;
        if (origCodeLen <= 0 || origCodeLen + delta >= 65535) {
            return null;
        }
        int codeStart = start + 8;
        int p = codeStart + origCodeLen;

        int exTableLen = u2(buf, p);
        p += 2;
        int exTableStart = p;
        p += exTableLen * 8;

        int subAttrCount = u2(buf, p);
        p += 2;

        // Rebuild sub-attributes, updating bytecode offsets and StackMapTable.
        boolean sawStackMap = false;
        List<byte[]> subAttrs = new ArrayList<byte[]>(subAttrCount + 1);
        for (int i = 0; i < subAttrCount; i++) {
            int subNameIdx = u2(buf, p);
            int subLen = u4(buf, p + 2);
            int subData = p + 6;
            String subName = utf8ByIndex.get(subNameIdx);
            if ("LineNumberTable".equals(subName)) {
                subAttrs.add(shiftLineNumberTable(subNameIdx, buf, subData, delta));
            } else if ("LocalVariableTable".equals(subName) || "LocalVariableTypeTable".equals(subName)) {
                subAttrs.add(shiftLocalVariableTable(subNameIdx, buf, subData, delta));
            } else if ("StackMapTable".equals(subName)) {
                sawStackMap = true;
                subAttrs.add(patchStackMapTable(subNameIdx, buf, subData, subLen, kind));
            } else if ("RuntimeVisibleTypeAnnotations".equals(subName) || "RuntimeInvisibleTypeAnnotations".equals(subName)) {
                // Drop code-level type annotations so stale bytecode offsets cannot appear.
            } else {
                byte[] copy = new byte[6 + subLen];
                System.arraycopy(buf, p, copy, 0, copy.length);
                subAttrs.add(copy);
            }
            p = subData + subLen;
        }

        // If our prefix introduced a branch target at offset 11 and the method had no StackMapTable (Java 6+), add one.
        if (!sawStackMap && kind.branchStackTag >= 0 && majorVersion >= 50) {
            ByteArrayOutputStream sm = new ByteArrayOutputStream(10);
            DataOutputStream smOut = new DataOutputStream(sm);
            smOut.writeShort(stackMapTableNameIndex);
            smOut.writeInt(4); // u2 count(1) + u1 frame_type(75) + u1 tag
            smOut.writeShort(1);
            smOut.writeByte(64 + 11); // same_locals_1_stack_item_frame at offset 11
            smOut.writeByte(kind.branchStackTag);
            subAttrs.add(sm.toByteArray());
        }

        byte[] prefix = buildPrefix(kind, methodRef);

        ByteArrayOutputStream codeAttr = new ByteArrayOutputStream(len + delta + 32);
        DataOutputStream out = new DataOutputStream(codeAttr);
        out.writeShort(Math.max(origMaxStack, kind.requiredStack));
        out.writeShort(origMaxLocals);
        out.writeInt(origCodeLen + delta);
        out.write(prefix);
        out.write(buf, codeStart, origCodeLen);

        out.writeShort(exTableLen);
        for (int i = 0; i < exTableLen; i++) {
            int base = exTableStart + i * 8;
            out.writeShort(u2(buf, base) + delta);
            out.writeShort(u2(buf, base + 2) + delta);
            out.writeShort(u2(buf, base + 4) + delta);
            out.writeShort(u2(buf, base + 6));
        }

        out.writeShort(subAttrs.size());
        for (byte[] attr : subAttrs) {
            out.write(attr);
        }
        return codeAttr.toByteArray();
    }

    private static byte[] buildPrefix(Kind kind, int methodRef) {
        byte hi = (byte) ((methodRef >>> 8) & 0xFF);
        byte lo = (byte) (methodRef & 0xFF);
        switch (kind) {
            case VOID_ZERO_ARGS:
                return new byte[]{
                        (byte) 0xB8, hi, lo, // invokestatic
                        0x00                 // nop
                };
            case STATIC_DOUBLE_ARG:
                return new byte[]{
                        0x26,                // dload_0
                        (byte) 0xB8, hi, lo, // invokestatic
                        0x47,                // dstore_0
                        0x00, 0x00, 0x00
                };
            case VOID_THIS:
                return new byte[]{
                        0x2A,                // aload_0
                        (byte) 0xB8, hi, lo  // invokestatic
                };
            case VOID_THIS_BOOL:
                return new byte[]{
                        0x2A,                // aload_0
                        0x1B,                // iload_1
                        (byte) 0xB8, hi, lo, // invokestatic
                        0x00, 0x00, 0x00     // nop x3 (total 8)
                };
            case INT_ADVANCE_2:
                return new byte[]{
                        0x2A,                // 0: aload_0
                        0x1F,                // 1: lload_1
                        0x1D,                // 2: iload_3
                        (byte) 0xB8, hi, lo, // 3: invokestatic
                        0x59,                // 6: dup
                        (byte) 0x9B, 0x00, 0x04, // 7: iflt +4 (-> 11)
                        (byte) 0xAC,         // 10: ireturn
                        0x57                 // 11: pop
                };
            case INT_ADVANCE_1:
                return new byte[]{
                        0x2A,                // 0: aload_0
                        0x1F,                // 1: lload_1
                        0x04,                // 2: iconst_1 (advanceGameTime = true)
                        (byte) 0xB8, hi, lo, // 3: invokestatic
                        0x59,                // 6: dup
                        (byte) 0x9B, 0x00, 0x04, // 7: iflt +4 (-> 11)
                        (byte) 0xAC,         // 10: ireturn
                        0x57                 // 11: pop
                };
            case LONG_RETURN_NON_NEG:
                return new byte[]{
                        0x00,                // 0: nop
                        (byte) 0xB8, hi, lo, // 1: invokestatic
                        0x5C,                // 4: dup2
                        0x09,                // 5: lconst_0
                        (byte) 0x94,         // 6: lcmp
                        (byte) 0x9B, 0x00, 0x04, // 7: iflt +4 (-> 11)
                        (byte) 0xAD,         // 10: lreturn
                        0x58                 // 11: pop2
                };
            case DOUBLE_RETURN_NON_NEG:
                return new byte[]{
                        0x00,                // 0: nop
                        (byte) 0xB8, hi, lo, // 1: invokestatic
                        0x5C,                // 4: dup2
                        0x0E,                // 5: dconst_0
                        (byte) 0x97,         // 6: dcmpl (NaN -> -1)
                        (byte) 0x9B, 0x00, 0x04, // 7: iflt +4 (-> 11)
                        (byte) 0xAF,         // 10: dreturn
                        0x58                 // 11: pop2
                };
            default:
                throw new IllegalArgumentException("Unknown patch kind: " + kind);
        }
    }

    private static byte[] shiftLineNumberTable(int nameIdx, byte[] buf, int dataStart, int delta) throws IOException {
        int count = u2(buf, dataStart);
        ByteArrayOutputStream out = new ByteArrayOutputStream(8 + count * 4);
        DataOutputStream d = new DataOutputStream(out);
        d.writeShort(nameIdx);
        d.writeInt(2 + count * 4);
        d.writeShort(count);
        for (int i = 0; i < count; i++) {
            int off = dataStart + 2 + i * 4;
            d.writeShort(u2(buf, off) + delta);
            d.writeShort(u2(buf, off + 2));
        }
        return out.toByteArray();
    }

    private static byte[] shiftLocalVariableTable(int nameIdx, byte[] buf, int dataStart, int delta) throws IOException {
        int count = u2(buf, dataStart);
        ByteArrayOutputStream out = new ByteArrayOutputStream(8 + count * 10);
        DataOutputStream d = new DataOutputStream(out);
        d.writeShort(nameIdx);
        d.writeInt(2 + count * 10);
        d.writeShort(count);
        for (int i = 0; i < count; i++) {
            int off = dataStart + 2 + i * 10;
            d.writeShort(u2(buf, off) + delta);
            d.writeShort(u2(buf, off + 2));
            d.writeShort(u2(buf, off + 4));
            d.writeShort(u2(buf, off + 6));
            d.writeShort(u2(buf, off + 8));
        }
        return out.toByteArray();
    }

    private static byte[] patchStackMapTable(int nameIdx, byte[] buf, int dataStart, int dataLen, Kind kind) throws IOException {
        int count = u2(buf, dataStart);
        int delta = kind.delta;
        ByteArrayOutputStream body = new ByteArrayOutputStream(dataLen + 8);
        DataOutputStream d = new DataOutputStream(body);

        if (kind.branchStackTag >= 0) {
            // Prefix is 12 bytes with its single branch target at offset 11.
            // Prepending a frame at offset 11 shifts the original entry 0 from origDelta to 11 + origDelta + 1 = 12 + origDelta,
            // so original offset_delta values stay valid; we still walk frames to shift any ITEM_Uninitialized offsets.
            d.writeShort(count + 1);
            d.writeByte(64 + 11);
            d.writeByte(kind.branchStackTag);
        } else {
            d.writeShort(count);
        }

        int p = dataStart + 2;
        for (int i = 0; i < count; i++) {
            boolean shiftFirstOffset = (i == 0 && kind.branchStackTag < 0);
            int frameType = buf[p++] & 0xFF;
            if (frameType <= 63) {
                if (shiftFirstOffset) {
                    int newDelta = frameType + delta;
                    if (newDelta <= 63) {
                        d.writeByte(newDelta);
                    } else {
                        d.writeByte(251); // same_frame_extended
                        d.writeShort(newDelta);
                    }
                } else {
                    d.writeByte(frameType);
                }
            } else if (frameType <= 127) {
                if (shiftFirstOffset) {
                    int newDelta = (frameType - 64) + delta;
                    if (newDelta <= 63) {
                        d.writeByte(64 + newDelta);
                    } else {
                        d.writeByte(247); // same_locals_1_stack_item_frame_extended
                        d.writeShort(newDelta);
                    }
                } else {
                    d.writeByte(frameType);
                }
                p = copyVerificationTypes(buf, p, 1, delta, d);
            } else if (frameType == 247) {
                int offDelta = u2(buf, p);
                p += 2;
                d.writeByte(frameType);
                d.writeShort(shiftFirstOffset ? offDelta + delta : offDelta);
                p = copyVerificationTypes(buf, p, 1, delta, d);
            } else if (frameType >= 248 && frameType <= 251) {
                int offDelta = u2(buf, p);
                p += 2;
                d.writeByte(frameType);
                d.writeShort(shiftFirstOffset ? offDelta + delta : offDelta);
            } else if (frameType >= 252 && frameType <= 254) {
                int offDelta = u2(buf, p);
                p += 2;
                d.writeByte(frameType);
                d.writeShort(shiftFirstOffset ? offDelta + delta : offDelta);
                p = copyVerificationTypes(buf, p, frameType - 251, delta, d);
            } else if (frameType == 255) {
                int offDelta = u2(buf, p);
                p += 2;
                d.writeByte(frameType);
                d.writeShort(shiftFirstOffset ? offDelta + delta : offDelta);
                int numLocals = u2(buf, p);
                p += 2;
                d.writeShort(numLocals);
                p = copyVerificationTypes(buf, p, numLocals, delta, d);
                int numStack = u2(buf, p);
                p += 2;
                d.writeShort(numStack);
                p = copyVerificationTypes(buf, p, numStack, delta, d);
            } else {
                throw new IOException("Unsupported StackMapTable frame_type " + frameType);
            }
        }

        byte[] payload = body.toByteArray();
        ByteArrayOutputStream attr = new ByteArrayOutputStream(6 + payload.length);
        DataOutputStream aOut = new DataOutputStream(attr);
        aOut.writeShort(nameIdx);
        aOut.writeInt(payload.length);
        aOut.write(payload);
        return attr.toByteArray();
    }

    private static int copyVerificationTypes(byte[] buf, int pos, int count, int delta, DataOutputStream out) throws IOException {
        for (int i = 0; i < count; i++) {
            int tag = buf[pos++] & 0xFF;
            out.writeByte(tag);
            if (tag == 7) { // ITEM_Object: u2 cpool_index
                out.writeShort(u2(buf, pos));
                pos += 2;
            } else if (tag == 8) { // ITEM_Uninitialized: u2 offset (points to `new` instruction)
                out.writeShort(u2(buf, pos) + delta);
                pos += 2;
            }
        }
        return pos;
    }

    private static int ensureUtf8(DataOutputStream cpOut, int[] nextIdx, Map<String, Integer> cache, String value) throws IOException {
        Integer existing = cache.get(value);
        if (existing != null) {
            return existing;
        }
        int idx = nextIdx[0]++;
        cpOut.writeByte(1);
        cpOut.writeUTF(value);
        cache.put(value, idx);
        return idx;
    }

    private static int ensureClass(DataOutputStream cpOut, int[] nextIdx, Map<String, Integer> utf8Cache,
                                   Map<String, Integer> classCache, String internalName) throws IOException {
        Integer existing = classCache.get(internalName);
        if (existing != null) {
            return existing;
        }
        int nameIdx = ensureUtf8(cpOut, nextIdx, utf8Cache, internalName);
        int idx = nextIdx[0]++;
        cpOut.writeByte(7);
        cpOut.writeShort(nameIdx);
        classCache.put(internalName, idx);
        return idx;
    }

    private static int ensureMethodRef(DataOutputStream cpOut, int[] nextIdx, Map<String, Integer> utf8Cache,
                                       Map<String, Integer> classCache, Map<String, Integer> refCache,
                                       String owner, String name, String desc) throws IOException {
        String key = owner + "." + name + desc;
        Integer existing = refCache.get(key);
        if (existing != null) {
            return existing;
        }
        int classIdx = ensureClass(cpOut, nextIdx, utf8Cache, classCache, owner);
        int nameIdx = ensureUtf8(cpOut, nextIdx, utf8Cache, name);
        int descIdx = ensureUtf8(cpOut, nextIdx, utf8Cache, desc);
        int natIdx = nextIdx[0]++;
        cpOut.writeByte(12); // CONSTANT_NameAndType
        cpOut.writeShort(nameIdx);
        cpOut.writeShort(descIdx);
        int refIdx = nextIdx[0]++;
        cpOut.writeByte(10); // CONSTANT_Methodref
        cpOut.writeShort(classIdx);
        cpOut.writeShort(natIdx);
        refCache.put(key, refIdx);
        return refIdx;
    }

    private static int skipAttributes(byte[] buf, int pos) {
        int count = u2(buf, pos);
        pos += 2;
        for (int i = 0; i < count; i++) {
            int len = u4(buf, pos + 2);
            pos += 6 + len;
        }
        return pos;
    }

    private static int u2(byte[] b, int off) {
        return ((b[off] & 0xFF) << 8) | (b[off + 1] & 0xFF);
    }

    private static int u4(byte[] b, int off) {
        return ((b[off] & 0xFF) << 24) | ((b[off + 1] & 0xFF) << 16) | ((b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
    }

    private static String decodeModifiedUtf8(byte[] buf, int off, int len) {
        // ASCII fast path (all class/method/attribute names are ASCII).
        for (int i = 0; i < len; i++) {
            if ((buf[off + i] & 0x80) != 0) {
                return new String(buf, off, len, StandardCharsets.UTF_8);
            }
        }
        return new String(buf, off, len, StandardCharsets.US_ASCII);
    }
}

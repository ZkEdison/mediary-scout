import { describe, expect, it } from "vitest";
import {
  createPan115EcdhCipher,
  decompressLz4Block,
  generatePan115Signature,
  generatePan115Token,
} from "./pan115-rapid-upload.js";

describe("115 rapid upload protocol helpers", () => {
  it("decompresses a literal-only LZ4 block", () => {
    const block = Buffer.from([0x50, ...Buffer.from("hello")]);
    expect(decompressLz4Block(block).toString("utf8")).toBe("hello");
  });

  it("creates a 30-byte compressed P-224 public key and 48-byte token", () => {
    const cipher = createPan115EcdhCipher();
    expect(cipher.publicKey).toHaveLength(30);
    expect(cipher.publicKey[0]).toBe(29);
    expect([2, 3]).toContain(cipher.publicKey[1]);
    const token = Buffer.from(cipher.encodeToken(1797922000000), "base64");
    expect(token).toHaveLength(48);
    expect(cipher.encrypt(Buffer.from("abc"))).toHaveLength(16);
  });

  it("generates deterministic sig/token fields", () => {
  const sig = generatePan115Signature("123456789", "u".repeat(40), "A".repeat(40), "U_1_0");
    expect(sig).toMatch(/^[0-9A-F]{40}$/);
    const token = generatePan115Token({
    userId: "123456789",
      fileId: "A".repeat(40),
      preid: "B".repeat(40),
      timestamp: "1797922000000",
      fileSize: "1705218049",
      signKey: "",
      signVal: "",
    });
    expect(token).toMatch(/^[0-9a-f]{32}$/);
  });
});

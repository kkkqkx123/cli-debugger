/**
 * JDWP signature conversion
 */

/** Convert a JVM type signature to a readable type name */
export function jdwpSignatureToType(signature: string): string {
  if (!signature || signature.length === 0) return "unknown";
  switch (signature[0]) {
    case "B":
      return "byte";
    case "C":
      return "char";
    case "D":
      return "double";
    case "F":
      return "float";
    case "I":
      return "int";
    case "J":
      return "long";
    case "L": {
      // Object type: "Ljava/lang/String;" -> "java.lang.String"
      const inner = signature.substring(1, signature.length - 1);
      return inner.replace(/\//g, ".");
    }
    case "S":
      return "short";
    case "Z":
      return "boolean";
    case "[":
      return `${jdwpSignatureToType(signature.substring(1))}[]`;
    default:
      return signature;
  }
}

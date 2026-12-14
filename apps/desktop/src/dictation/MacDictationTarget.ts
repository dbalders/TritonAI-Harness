import type { loadMacSkillInput } from "../skillRecording/MacSkillInput.ts";

// Keep only an AX reference and the caret offset. Never read the field's contents.
export function macDictationTarget(
  native: Awaited<ReturnType<typeof loadMacSkillInput>>,
  harnessPid: number,
) {
  const {
    call,
    D,
    copyAttribute,
    identity,
    ownerPid,
    systemElement,
    release,
    shortTimeout,
    attributeNames,
  } = native;
  const selectedText = attributeNames.get("AXSelectedText");
  function caret(element: bigint) {
    const field = identity(element);
    if (
      !field ||
      field.protected ||
      !["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].includes(field.role)
    )
      return null;
    const writable = Buffer.alloc(1);
    if (
      call<number>(
        "ax",
        "AXUIElementIsAttributeSettable",
        D.I32,
        [D.BigInt, D.BigInt, D.U8Array],
        [element, selectedText, writable],
      ) !== 0 ||
      !writable[0]
    )
      return null;
    const { pointer } = copyAttribute(element, "AXSelectedTextRange");
    if (!pointer) return null;
    try {
      const range = Buffer.alloc(16);
      // kAXValueCFRangeType = 4; a nonempty range would replace selected text.
      if (
        !call<boolean>(
          "ax",
          "AXValueGetValue",
          D.Boolean,
          [D.BigInt, D.I32, D.U8Array],
          [pointer, 4, range],
        )
      )
        return null;
      const index = range.readBigInt64LE();
      return index >= 0n && range.readBigInt64LE(8) === 0n ? index : null;
    } finally {
      release(pointer);
    }
  }
  const focus = () => copyAttribute(systemElement, "AXFocusedUIElement").pointer;
  const field = focus();
  if (!field) return null;
  shortTimeout(field);
  const pid = ownerPid(field);
  const position = pid && pid !== harnessPid ? caret(field) : null;
  if (position === null) {
    release(field);
    return null;
  }
  const current = () => {
    const next = focus();
    if (!next) return false;
    try {
      return (
        ownerPid(next) === pid &&
        call<boolean>("cf", "CFEqual", D.Boolean, [D.BigInt, D.BigInt], [field, next]) &&
        caret(field) === position
      );
    } finally {
      release(next);
    }
  };
  return {
    current,
    insert(text: string) {
      if (!text.trim() || text.includes("\0") || !current()) return false;
      const value = call<bigint>(
        "cf",
        "CFStringCreateWithCString",
        D.BigInt,
        [D.BigInt, D.String, D.U32],
        [0n, text, 0x08000100],
      );
      if (!value) return false;
      try {
        return (
          call<number>(
            "ax",
            "AXUIElementSetAttributeValue",
            D.I32,
            [D.BigInt, D.BigInt, D.BigInt],
            [field, selectedText, value],
          ) === 0
        );
      } finally {
        release(value);
      }
    },
    close: () => release(field),
  };
}

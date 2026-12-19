/**
 * PDF inspect + fill, ported from the legacy documents pipeline (23 §1, §2.3).
 *
 * Contract preserved verbatim: nonempty `%PDF-` bytes up to 10 MiB, 1–500 pages,
 * encrypted and XFA forms refused with their own sentences, only text and checkbox
 * fields fillable, unknown/mistyped/oversize/unsupported fields refused by name, and
 * every action entry point (OpenAction/AA/A/JS/JavaScript) stripped from the output
 * before it is re-serialised. Scripts are never executed.
 */
import {
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  type PDFField,
  PDFHexString,
  PDFName,
  type PDFObject,
  PDFOptionList,
  PDFRadioGroup,
  PDFString,
  PDFTextField,
  StandardFonts,
} from "pdf-lib";
import { PageError } from "./errors";

export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_PAGES = 500;
export const MAX_PDF_FIELD_TEXT = 10_000;

export class PdfError extends PageError {
  constructor(message: string) {
    super(message, 422);
    this.name = "PdfError";
  }
}

export type PdfFieldValue = {
  name: string;
  value: string;
  type: "text" | "checkbox" | "unsupported";
};

export type PdfInspection = {
  pageCount: number;
  fields: PdfFieldValue[];
};

async function pdfOperation<T>(
  operation: () => Promise<T>,
  fallback: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PdfError) throw error;
    throw new PdfError(fallback);
  }
}

async function loadPdf(bytes: Uint8Array): Promise<PDFDocument> {
  if (
    !bytes.length ||
    bytes.length > MAX_PDF_BYTES ||
    Buffer.from(bytes.subarray(0, 1024)).indexOf("%PDF-") < 0
  ) {
    throw new PdfError("Invalid PDF: expected nonempty PDF bytes up to 10 MiB");
  }
  try {
    const doc = await PDFDocument.load(new Uint8Array(bytes), {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
    if (doc.isEncrypted) throw new PdfError("Encrypted PDFs are not supported");
    if (
      doc.catalog
        .lookupMaybe(PDFName.of("AcroForm"), PDFDict)
        ?.has(PDFName.of("XFA"))
    ) {
      throw new PdfError("Unsupported XFA PDF form");
    }
    if (doc.getPageCount() < 1 || doc.getPageCount() > MAX_PDF_PAGES)
      throw new PdfError("PDF must contain between 1 and 500 pages");
    return doc;
  } catch (error) {
    if (error instanceof PdfError) throw error;
    if (error instanceof Error && /encrypt/i.test(error.message))
      throw new PdfError("Encrypted PDFs are not supported");
    throw new PdfError("Invalid or malformed PDF");
  }
}

function inspectField(field: PDFField): PdfFieldValue {
  const name = field.getName();
  if (field instanceof PDFTextField) {
    const value = field.acroField.dict.lookup(PDFName.of("V"));
    if (
      value !== undefined &&
      !(value instanceof PDFString) &&
      !(value instanceof PDFHexString)
    ) {
      throw new PdfError(
        "Cannot inspect PDF: a text field contains a malformed value",
      );
    }
    return { name, value: field.getText() ?? "", type: "text" };
  }
  if (field instanceof PDFCheckBox)
    return { name, value: String(field.isChecked()), type: "checkbox" };
  const value =
    field instanceof PDFDropdown || field instanceof PDFOptionList
      ? field.getSelected().join(", ")
      : field instanceof PDFRadioGroup
        ? (field.getSelected() ?? "")
        : "";
  return { name, value, type: "unsupported" };
}

export async function inspectPdf(bytes: Uint8Array): Promise<PdfInspection> {
  return pdfOperation(async () => {
    const doc = await loadPdf(bytes);
    return {
      pageCount: doc.getPageCount(),
      fields: doc.getForm().getFields().map(inspectField),
    };
  }, "Cannot inspect PDF: the document contains malformed or unsupported form fields");
}

/** Strip action entry points in the new output; never execute PDF scripts. */
function removeActions(doc: PDFDocument): void {
  const visited = new Set<PDFObject>();
  const visit = (object: PDFObject): void => {
    if (visited.has(object)) return;
    visited.add(object);
    if (object instanceof PDFDict) {
      for (const key of ["OpenAction", "AA", "A", "JS", "JavaScript"])
        object.delete(PDFName.of(key));
      for (const value of object.values()) visit(value);
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) visit(value);
    }
  };
  for (const [, object] of doc.context.enumerateIndirectObjects())
    visit(object);
}

export async function fillPdf(
  bytes: Uint8Array,
  values: Record<string, string | boolean>,
): Promise<Uint8Array> {
  return pdfOperation(async () => {
    const doc = await loadPdf(bytes);
    const form = doc.getForm();
    const fields = new Map(
      form.getFields().map((field) => [field.getName(), field]),
    );
    for (const [name, value] of Object.entries(values)) {
      const field = fields.get(name);
      if (!field) throw new PdfError(`Unknown PDF field: ${name}`);
      if (field instanceof PDFTextField) {
        if (typeof value !== "string")
          throw new PdfError(`PDF text field requires a string: ${name}`);
        if (value.length > MAX_PDF_FIELD_TEXT)
          throw new PdfError(`PDF text field value is too long: ${name}`);
        field.setText(value);
      } else if (field instanceof PDFCheckBox) {
        if (typeof value !== "boolean")
          throw new PdfError(`PDF checkbox requires a boolean: ${name}`);
        if (value) field.check();
        else field.uncheck();
      } else {
        throw new PdfError(`Unsupported PDF field: ${name}`);
      }
    }
    removeActions(doc);
    try {
      form.updateFieldAppearances(await doc.embedFont(StandardFonts.Helvetica));
      return await doc.save();
    } catch {
      throw new PdfError(
        "Could not render PDF field values; use characters supported by this form's font or choose a compatible PDF form",
      );
    }
  }, "Could not fill PDF: the document contains malformed or unsupported form fields");
}

/**
 * A synthetic two-page permission form for tests and the sample pipeline. Personal
 * details stay blank until supplied; the form is not a real organization's.
 */
export async function createSamplePdf(): Promise<Uint8Array> {
  return pdfOperation(async () => {
    const doc = await PDFDocument.create();
    doc.setTitle("Community visit - permission form");
    const regular = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const form = doc.getForm();
    const first = doc.addPage([612, 792]);
    const second = doc.addPage([612, 792]);
    first.drawText("Community visit", {
      x: 48,
      y: 710,
      size: 28,
      font: bold,
    });
    second.drawText("Permission & contacts", {
      x: 48,
      y: 710,
      size: 28,
      font: bold,
    });
    const addText = (
      page: typeof first,
      name: string,
      label: string,
      y: number,
      multiline = false,
    ) => {
      page.drawText(label, { x: 48, y: y + 40, size: 11, font: bold });
      const field = form.createTextField(name);
      if (multiline) field.enableMultiline();
      field.addToPage(page, {
        x: 48,
        y,
        width: 516,
        height: multiline ? 62 : 30,
        borderWidth: 1,
      });
      field.setFontSize(12);
    };
    addText(first, "participant_name", "Participant name", 395);
    addText(first, "guardian_name", "Parent or guardian name", 305);
    addText(second, "emergency_contact", "Emergency contact name", 580);
    addText(second, "emergency_phone", "Emergency contact phone", 490);
    addText(
      second,
      "additional_notes",
      "Additional notes (optional)",
      375,
      true,
    );
    const permission = form.createCheckBox("permission_granted");
    permission.addToPage(second, {
      x: 48,
      y: 290,
      width: 18,
      height: 18,
      borderWidth: 1,
    });
    second.drawText(
      "I give permission for the participant to attend the community visit.",
      { x: 78, y: 295, size: 11, font: regular },
    );
    form.updateFieldAppearances(regular);
    return doc.save();
  }, "Could not create the sample PDF");
}

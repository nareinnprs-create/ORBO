/**
 * PDF pipeline pure contract (23 §1.1, §2.3): the sample form is two pages with
 * blank fields; fill round-trips text and checkbox values without touching the
 * source; unknown/mistyped/oversize fields are refused by name; malformed and
 * non-PDF bytes are 422 PdfError.
 */
import { expect, test } from "bun:test";
import {
  createSamplePdf,
  fillPdf,
  inspectPdf,
  PdfError,
} from "../src/pages/pdf";

test("sample is a 2-page form with blank fields", async () => {
  const sample = await createSamplePdf();
  const inspection = await inspectPdf(sample);
  expect(inspection.pageCount).toBe(2);
  const names = inspection.fields.map((field) => field.name);
  expect(names).toEqual([
    "participant_name",
    "guardian_name",
    "emergency_contact",
    "emergency_phone",
    "additional_notes",
    "permission_granted",
  ]);
  expect(
    inspection.fields.every(
      (field) => field.value === "" || field.value === "false",
    ),
  ).toBe(true);
});

test("fill round-trips text and checkbox, leaving the source untouched", async () => {
  const sample = await createSamplePdf();
  const before = await inspectPdf(sample);
  const filled = await fillPdf(sample, {
    participant_name: "Ada Lovelace",
    permission_granted: true,
  });
  const after = await inspectPdf(filled);
  const value = (name: string) =>
    after.fields.find((field) => field.name === name)?.value;
  expect(value("participant_name")).toBe("Ada Lovelace");
  expect(value("permission_granted")).toBe("true");
  expect(value("guardian_name")).toBe("");
  // The source bytes still inspect blank: filling never mutates the original.
  const source = await inspectPdf(sample);
  expect(source.fields).toEqual(before.fields);
});

test("unchecking clears a checked box", async () => {
  const sample = await createSamplePdf();
  const checked = await fillPdf(sample, { permission_granted: true });
  const unchecked = await fillPdf(checked, { permission_granted: false });
  const inspection = await inspectPdf(unchecked);
  expect(
    inspection.fields.find((field) => field.name === "permission_granted")
      ?.value,
  ).toBe("false");
});

test("unknown, mistyped and oversize fields are refused by name", async () => {
  const sample = await createSamplePdf();
  await expect(fillPdf(sample, { nope: "x" })).rejects.toThrow(
    "Unknown PDF field: nope",
  );
  await expect(fillPdf(sample, { participant_name: true })).rejects.toThrow(
    "PDF text field requires a string: participant_name",
  );
  await expect(fillPdf(sample, { permission_granted: "yes" })).rejects.toThrow(
    "PDF checkbox requires a boolean: permission_granted",
  );
  await expect(
    fillPdf(sample, { participant_name: "x".repeat(10_001) }),
  ).rejects.toThrow("PDF text field value is too long: participant_name");
});

test("non-PDF bytes are a 422 PdfError", async () => {
  await expect(
    inspectPdf(new TextEncoder().encode("not a pdf")),
  ).rejects.toThrow(PdfError);
  try {
    await inspectPdf(new TextEncoder().encode("not a pdf"));
  } catch (error) {
    expect((error as PdfError).status).toBe(422);
  }
});

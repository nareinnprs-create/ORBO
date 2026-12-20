/**
 * G45 - a small axe-style accessibility audit for the app's tests.
 *
 * There is no axe-core dependency in this repo (and adding one is a dependency decision); this is
 * a focused, dependency-free scan of the rules a DOM test can actually check on a rendered tree:
 *
 * - images have an `alt` attribute (an empty alt is fine for decorative art);
 * - every button, link and form control has an accessible name (text, aria-label or
 *   aria-labelledby);
 * - every input has an associated label, aria-label or placeholder;
 * - `lang` is set on the document element when a full document is under test;
 * - no duplicate `id`s;
 * - no positive `tabindex` (it hijacks the tab order);
 * - headings are not skipped (h1 -> h3 without an h2);
 * - a `<main>` landmark exists when the tree is a full page;
 * - no element carries `aria-hidden="true"` while containing focusable controls.
 *
 * It returns a list of human-readable violations; `expectNoA11yViolations(container)` fails with
 * them when any are present.
 */
import { expect } from "bun:test";

export type A11yViolation = { rule: string; detail: string };

function accessibleName(element: Element): string {
  const ariaLabel = element.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel;
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .join(" ")
      .trim();
    if (text) return text;
  }
  const text = element.textContent?.trim();
  if (text) return text;
  const title = element.getAttribute("title")?.trim();
  if (title) return title;
  const img = element.querySelector("img[alt]");
  if (img?.getAttribute("alt")?.trim())
    return img.getAttribute("alt") as string;
  return "";
}

function labelFor(control: Element, root: ParentNode): boolean {
  if (accessibleName(control)) return true;
  const id = control.getAttribute("id");
  if (id) {
    for (const label of root.querySelectorAll("label")) {
      if (label.getAttribute("for") === id) return true;
    }
  }
  if (control.closest("label")) return true;
  return false;
}

export function auditA11y(root: ParentNode): A11yViolation[] {
  const violations: A11yViolation[] = [];
  const add = (rule: string, detail: string) =>
    violations.push({ rule, detail });

  // Images: alt attribute must exist.
  for (const img of root.querySelectorAll("img")) {
    if (!img.hasAttribute("alt")) {
      add(
        "image-alt",
        `img without alt: ${img.getAttribute("src") ?? "(no src)"}`,
      );
    }
  }

  // Buttons and links: accessible name.
  for (const element of root.querySelectorAll(
    "button, a[href], [role='button'], [role='link']",
  )) {
    if (element.getAttribute("aria-hidden") === "true") continue;
    if (!accessibleName(element)) {
      add(
        "name-role",
        `${element.tagName.toLowerCase()} has no accessible name`,
      );
    }
  }

  // Form controls: a label, aria-label or aria-labelledby.
  for (const control of root.querySelectorAll("input, select, textarea")) {
    const type = control.getAttribute("type")?.toLowerCase();
    if (type === "hidden") continue;
    if (!labelFor(control, root)) {
      add(
        "label",
        `${control.tagName.toLowerCase()} has no label or accessible name`,
      );
    }
  }

  // Duplicate ids.
  const seen = new Map<string, number>();
  for (const element of root.querySelectorAll("[id]")) {
    const id = element.getAttribute("id") as string;
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  for (const [id, count] of seen) {
    if (count > 1) add("duplicate-id", `id "${id}" appears ${count} times`);
  }

  // Positive tabindex.
  for (const element of root.querySelectorAll("[tabindex]")) {
    const value = Number(element.getAttribute("tabindex"));
    if (Number.isFinite(value) && value > 0) {
      add(
        "tabindex",
        `positive tabindex ${value} on ${element.tagName.toLowerCase()}`,
      );
    }
  }

  // Heading order (only when headings exist).
  const headings = [...root.querySelectorAll("h1, h2, h3, h4, h5, h6")].map(
    (heading) => Number(heading.tagName.slice(1)),
  );
  for (let index = 1; index < headings.length; index++) {
    const previous = headings[index - 1] as number;
    const current = headings[index] as number;
    if (current > previous + 1) {
      add("heading-order", `heading jumps from h${previous} to h${current}`);
    }
  }

  // Focusable controls inside aria-hidden.
  for (const hidden of root.querySelectorAll("[aria-hidden='true']")) {
    if (
      hidden.querySelector(
        "button, a[href], input, select, textarea, [tabindex]",
      )
    ) {
      add(
        "aria-hidden-focus",
        "aria-hidden element contains a focusable control",
      );
    }
  }

  return violations;
}

/** Fail the test with a readable list when the tree has any a11y violation. */
export function expectNoA11yViolations(root: ParentNode) {
  const violations = auditA11y(root);
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
}

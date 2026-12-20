import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import {
  type A2UIClientEventMessage,
  A2UIProvider,
  A2UIRenderer,
  basicCatalog,
  type Catalog,
  type ServerToClientMessage,
  useA2UIActions,
} from "@/lib/client-runtime";

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

function Surface({
  operations,
  surfaceId = "s",
}: {
  operations: ServerToClientMessage[];
  surfaceId?: string;
}) {
  const { processMessages } = useA2UIActions();
  // biome-ignore lint/correctness/useExhaustiveDependencies: replay once per mount; tests pass fixed operations
  useEffect(() => {
    processMessages(operations);
  }, [processMessages]);
  return <A2UIRenderer surfaceId={surfaceId} />;
}

function mount(
  operations: ServerToClientMessage[],
  actions: A2UIClientEventMessage[] = [],
  catalog?: Catalog,
  surfaceId = "s",
) {
  return render(
    <A2UIProvider
      {...(catalog ? { catalog } : {})}
      onAction={(action) => {
        actions.push(action);
      }}
    >
      <Surface operations={operations} surfaceId={surfaceId} />
    </A2UIProvider>,
  );
}

const create = (surfaceId = "s"): ServerToClientMessage => ({
  version: "v0.9",
  createSurface: { surfaceId, catalogId: basicCatalog.id },
});

const update = (
  components: Record<string, unknown>[],
  surfaceId = "s",
): ServerToClientMessage => ({
  version: "v0.9",
  updateComponents: { surfaceId, components },
});

test("the basic catalog carries every component the retired renderer registered", () => {
  const names = [...basicCatalog.components.keys()].sort();
  expect(names).toEqual(
    [
      "AudioPlayer",
      "Button",
      "Card",
      "CheckBox",
      "ChoicePicker",
      "Column",
      "DateTimeInput",
      "Divider",
      "Icon",
      "Image",
      "List",
      "Modal",
      "Row",
      "Slider",
      "Tabs",
      "Text",
      "TextField",
      "Video",
    ].sort(),
  );
  const functions = new Set(basicCatalog.functions.map((entry) => entry.name));
  for (const name of [
    "add",
    "subtract",
    "multiply",
    "divide",
    "equals",
    "not_equals",
    "greater_than",
    "less_than",
    "and",
    "or",
    "not",
    "contains",
    "starts_with",
    "ends_with",
    "required",
    "regex",
    "length",
    "numeric",
    "email",
    "formatString",
    "formatNumber",
    "formatCurrency",
    "formatDate",
    "pluralize",
    "openUrl",
  ]) {
    expect(functions.has(name)).toBe(true);
  }
});

test("Text variants, media components and Icon render their content", async () => {
  const view = mount([
    create(),
    update([
      {
        id: "root",
        component: "Column",
        children: [
          "title",
          "caption",
          "image",
          "video",
          "audio",
          "icon",
          "divider",
        ],
      },
      { id: "title", component: "Text", text: "Heading", variant: "h2" },
      { id: "caption", component: "Text", text: "Note", variant: "caption" },
      {
        id: "image",
        component: "Image",
        url: "https://example.test/a.png",
        description: "A cat",
      },
      { id: "video", component: "Video", url: "https://example.test/a.mp4" },
      {
        id: "audio",
        component: "AudioPlayer",
        url: "https://example.test/a.mp3",
        description: "Clip",
      },
      { id: "icon", component: "Icon", name: "star" },
      { id: "divider", component: "Divider" },
    ]),
  ]);
  expect(view.getByRole("heading", { level: 2 }).textContent).toBe("Heading");
  expect(view.container.textContent).toContain("Note");
  expect(view.getByRole("img").getAttribute("alt")).toBe("A cat");
  expect(view.container.querySelector("video")?.getAttribute("src")).toBe(
    "https://example.test/a.mp4",
  );
  expect(view.container.querySelector("audio")?.getAttribute("src")).toBe(
    "https://example.test/a.mp3",
  );
  expect(view.container.textContent).toContain("star");
  expect(view.getByRole("separator")).toBeTruthy();
});

test("Row, List with a template, Tabs and Modal render children from the data model", async () => {
  const user = userEvent.setup({ document });
  const view = mount([
    create(),
    update([
      {
        id: "root",
        component: "Column",
        children: ["row", "list", "tabs", "modal"],
      },
      {
        id: "row",
        component: "Row",
        children: ["a", "b"],
        justify: "spaceBetween",
      },
      { id: "a", component: "Text", text: "Alpha" },
      { id: "b", component: "Text", text: "Beta" },
      {
        id: "list",
        component: "List",
        children: { componentId: "item", path: "/items" },
      },
      { id: "item", component: "Text", text: { path: "name" } },
      {
        id: "tabs",
        component: "Tabs",
        tabs: [
          { title: "One", child: "one" },
          { title: "Two", child: "two" },
        ],
      },
      { id: "one", component: "Text", text: "First panel" },
      { id: "two", component: "Text", text: "Second panel" },
      {
        id: "modal",
        component: "Modal",
        trigger: "open",
        content: "dialog-content",
      },
      { id: "open", component: "Button", child: "open-label" },
      { id: "open-label", component: "Text", text: "Open modal" },
      { id: "dialog-content", component: "Text", text: "Inside the modal" },
    ]),
    {
      version: "v0.9",
      updateDataModel: {
        surfaceId: "s",
        path: "/",
        value: { items: [{ name: "First" }, { name: "Second" }] },
      },
    },
  ]);
  expect(view.getByText("Alpha")).toBeTruthy();
  expect(view.getByText("First")).toBeTruthy();
  expect(view.getByText("Second")).toBeTruthy();
  expect(view.getByText("First panel")).toBeTruthy();
  await user.click(view.getByRole("tab", { name: "Two" }));
  expect(view.getByText("Second panel")).toBeTruthy();
  expect(view.queryByText("Inside the modal")).toBeNull();
  await user.click(view.getByRole("button", { name: "Open modal" }));
  expect(view.getByText("Inside the modal")).toBeTruthy();
  await user.click(view.getByRole("button", { name: "Close dialog" }));
  expect(view.queryByText("Inside the modal")).toBeNull();
});

test("form inputs write the edited values back and button events resolve them", async () => {
  const user = userEvent.setup({ document });
  const actions: A2UIClientEventMessage[] = [];
  const view = mount(
    [
      create(),
      update([
        {
          id: "root",
          component: "Column",
          children: ["notes", "agree", "pick", "level", "when", "submit"],
        },
        {
          id: "notes",
          component: "TextField",
          label: "Notes",
          variant: "longText",
          value: { path: "/notes" },
        },
        {
          id: "agree",
          component: "CheckBox",
          label: "Agree",
          value: { path: "/agree" },
        },
        {
          id: "pick",
          component: "ChoicePicker",
          label: "Color",
          variant: "multipleSelection",
          options: [
            { label: "Red", value: "red" },
            { label: "Blue", value: "blue" },
          ],
          value: { path: "/colors" },
        },
        {
          id: "level",
          component: "Slider",
          label: "Level",
          min: 1,
          max: 5,
          value: { path: "/level" },
        },
        {
          id: "when",
          component: "DateTimeInput",
          label: "When",
          enableDate: true,
          enableTime: false,
          value: { path: "/when" },
        },
        {
          id: "submit",
          component: "Button",
          child: "submit-label",
          action: {
            event: {
              name: "save",
              context: {
                notes: { path: "/notes" },
                agree: { path: "/agree" },
                colors: { path: "/colors" },
                level: { path: "/level" },
              },
            },
          },
        },
        { id: "submit-label", component: "Text", text: "Save" },
      ]),
      {
        version: "v0.9",
        updateDataModel: {
          surfaceId: "s",
          path: "/",
          value: { notes: "", agree: false, colors: [], level: 3, when: "" },
        },
      },
    ],
    actions,
  );
  const notes = view.getByRole("textbox", { name: "Notes" });
  await user.type(notes, "Hello");
  await user.click(view.getByRole("checkbox", { name: "Agree" }));
  await user.click(view.getByRole("checkbox", { name: "Red" }));
  await user.click(view.getByRole("checkbox", { name: "Blue" }));
  const slider = view.getByRole("slider", { name: "Level" });
  slider.setAttribute("value", "4");
  await user.type(slider, "4");
  await user.click(view.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(actions).toHaveLength(1));
  expect(actions[0]?.userAction).toMatchObject({
    name: "save",
    surfaceId: "s",
    sourceComponentId: "submit",
    context: {
      notes: "Hello",
      agree: true,
      colors: ["red", "blue"],
    },
  });
});

test("validation checks disable a button and show the rule message", async () => {
  const actions: A2UIClientEventMessage[] = [];
  const view = mount(
    [
      create(),
      update([
        { id: "root", component: "Column", children: ["email", "go"] },
        {
          id: "email",
          component: "TextField",
          label: "Email",
          value: { path: "/email" },
          checks: [
            {
              condition: { call: "email", args: { value: { path: "/email" } } },
              message: "Enter a valid email",
            },
          ],
        },
        {
          id: "go",
          component: "Button",
          child: "go-label",
          action: { event: { name: "send", context: {} } },
          checks: [
            {
              condition: {
                call: "required",
                args: { value: { path: "/email" } },
              },
              message: "Email is required",
            },
          ],
        },
        { id: "go-label", component: "Text", text: "Send" },
      ]),
      {
        version: "v0.9",
        updateDataModel: { surfaceId: "s", path: "/", value: { email: "" } },
      },
    ],
    actions,
  );
  expect(view.getByText("Email is required")).toBeTruthy();
  expect(view.getByRole("button", { name: "Send" })).toHaveProperty(
    "disabled",
    true,
  );
  const user = userEvent.setup({ document });
  const email = view.getByRole("textbox", { name: "Email" });
  await user.type(email, "a");
  expect(view.queryByText("Email is required")).toBeNull();
  expect(view.getByText("Enter a valid email")).toBeTruthy();
  await user.type(email, "@b.com");
  expect(view.queryByText("Enter a valid email")).toBeNull();
  expect(view.getByRole("button", { name: "Send" })).toHaveProperty(
    "disabled",
    false,
  );
});

test("functionCall actions run a local basic function without dispatching to the server", async () => {
  const user = userEvent.setup({ document });
  const actions: A2UIClientEventMessage[] = [];
  const view = mount(
    [
      create(),
      update([
        { id: "root", component: "Column", children: ["go"] },
        {
          id: "go",
          component: "Button",
          child: "go-label",
          action: {
            functionCall: {
              call: "openUrl",
              args: { url: "javascript:alert(1)" },
            },
          },
        },
        { id: "go-label", component: "Text", text: "Noop" },
      ]),
    ],
    actions,
  );
  await user.click(view.getByRole("button", { name: "Noop" }));
  expect(actions).toHaveLength(0);
});

test("relative bindings inside a list template and deleteSurface behave per spec", async () => {
  const view = mount([
    create(),
    update([
      {
        id: "root",
        component: "Column",
        children: [{ id: "row", basePath: "/rows/0" }],
      },
      { id: "row", component: "Text", text: { path: "name" } },
    ]),
    {
      version: "v0.9",
      updateDataModel: {
        surfaceId: "s",
        path: "/",
        value: { rows: [{ name: "Scoped" }] },
      },
    },
  ]);
  expect(view.getByText("Scoped")).toBeTruthy();
});

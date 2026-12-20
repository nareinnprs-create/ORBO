/**
 * Wave 3 module 7 — client-runtime (a2ui shim).
 *
 * The in-repo replacement for the retired `@copilotkit/a2ui-renderer` React surface. It implements
 * the A2UI v0.9 protocol surface the app consumes: the basic catalog's declarative components
 * (18 of them), `{ path }` data bindings, `{ call, args }` expressions through the basic function
 * library, list templates (`{ componentId, path }`), client-side validation checks, server events
 * and local function-call actions.
 *
 * Rendering is plain React against a per-surface store (components + data model) held in
 * `A2UIProvider`. The provider's `processMessages` applies the four server-to-client message kinds
 * (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`).
 */
import {
  type CSSProperties,
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

export type A2UIClientEventMessage = {
  userAction: {
    name: string;
    surfaceId: string;
    sourceComponentId?: string;
    context?: Record<string, unknown>;
  };
};

export type ServerToClientMessage = {
  version: string;
  createSurface?: {
    surfaceId: string;
    catalogId: string;
    theme?: unknown;
    sendDataModel?: boolean;
  };
  updateComponents?: {
    surfaceId: string;
    components: Record<string, unknown>[];
  };
  updateDataModel?: { surfaceId: string; path?: string; value?: unknown };
  deleteSurface?: { surfaceId: string };
};

export type ReactComponentImplementation = {
  name: string;
  render: (props: Record<string, unknown>) => ReactNode;
};

type CatalogFunction = {
  name: string;
  execute: (args: Record<string, unknown>, context: DataContext) => unknown;
};

export class Catalog {
  readonly components: Map<string, ReactComponentImplementation>;
  readonly functions: CatalogFunction[];
  readonly themeSchema: unknown;
  constructor(
    readonly id: string,
    components: ReactComponentImplementation[] = [],
    functions: CatalogFunction[] = [],
    themeSchema: unknown = undefined,
  ) {
    this.components = new Map(
      components.map((component) => [component.name, component]),
    );
    this.functions = functions;
    this.themeSchema = themeSchema;
  }
}

/** A value that may be a literal, a `{ path }` binding, or a `{ call, args }` expression. */
type Dynamic = unknown;

type SurfaceState = {
  id: string;
  components: Map<string, Record<string, unknown>>;
  model: Record<string, unknown>;
  sendDataModel: boolean;
};

type A2UIStore = {
  processMessages: (messages: ServerToClientMessage[]) => void;
  clearSurfaces: () => void;
  getSurface: (surfaceId: string) => SurfaceState | undefined;
  subscribe: (listener: () => void) => () => void;
  getVersion: () => number;
  /** Re-render subscribers after an in-place data-model edit (e.g. a field change). */
  notify: () => void;
  dispatch: (message: A2UIClientEventMessage) => void;
  catalog: Catalog;
  getError: () => string | null;
};

const A2UIContext = createContext<A2UIStore | null>(null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON Pointer resolution with `~1`/`~0` escapes and relative paths against `base`. */
function resolvePath(path: string, base: string): string {
  if (path.startsWith("/")) return path;
  if (path === "" || path === ".") return base;
  const trimmed =
    base.endsWith("/") && base.length > 1 ? base.slice(0, -1) : base;
  return `${trimmed === "/" ? "" : trimmed}/${path}`;
}

function parsePointer(path: string): string[] {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      segment.replace(/~([01])/g, (_, g) => (g === "1" ? "/" : "~")),
    );
}

function getAt(model: unknown, path: string): unknown {
  if (path === "/" || path === "") return model;
  let current: unknown = model;
  for (const segment of parsePointer(path)) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setAt(model: Record<string, unknown>, path: string, value: unknown) {
  if (path === "/" || path === "") {
    if (isRecord(value)) {
      for (const key of Object.keys(model)) delete model[key];
      Object.assign(model, value);
    }
    return;
  }
  const segments = parsePointer(path);
  if (segments.length === 0) return;
  let current: Record<string, unknown> | unknown[] = model;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index] as string;
    const next = current[segment as keyof typeof current] as unknown;
    if (!isRecord(next) && !Array.isArray(next)) {
      const container: Record<string, unknown> | unknown[] = /^\d+$/.test(
        segments[index + 1] ?? "",
      )
        ? []
        : {};
      (current as Record<string, unknown>)[segment] = container;
      current = container;
    } else {
      current = next as Record<string, unknown> | unknown[];
    }
  }
  const last = segments[segments.length - 1] as string;
  if (Array.isArray(current)) {
    if (value === undefined) current[Number(last)] = undefined;
    else current[Number(last)] = value;
  } else if (value === undefined) {
    delete current[last];
  } else {
    current[last] = value;
  }
}

/** Evaluates a dynamic value in a surface's data model at a base path. */
class DataContext {
  constructor(
    private readonly surface: SurfaceState,
    readonly path: string,
    private readonly catalog: Catalog,
    /**
     * When false, `{ call }` expressions are returned unevaluated. A Button's `checks` live on
     * the Button's own context and reference fields elsewhere in the surface (e.g. `/email`), so
     * evaluating them at the root would look up `/email` as a function argument and misread a
     * non-empty string as an expression call.
     */
    private readonly evaluateCalls = true,
  ) {}

  get model(): Record<string, unknown> {
    return this.surface.model;
  }

  set(path: string, value: unknown) {
    setAt(this.surface.model, resolvePath(path, this.path), value);
  }

  resolve(value: Dynamic): unknown {
    if (!isRecord(value)) return value;
    if (typeof value.path === "string") {
      return getAt(this.model, resolvePath(value.path, this.path));
    }
    if (typeof value.call === "string") {
      if (!this.evaluateCalls) return value;
      const args: Record<string, unknown> = {};
      const rawArgs = isRecord(value.args) ? value.args : {};
      for (const [key, arg] of Object.entries(rawArgs)) {
        args[key] = this.resolve(arg);
      }
      return this.callFunction(value.call, args);
    }
    return value;
  }

  /** Resolve a value deeply (used for action contexts, which may nest bindings). */
  resolveDeep(value: unknown): unknown {
    if (Array.isArray(value))
      return value.map((item) => this.resolveDeep(item));
    if (isRecord(value)) {
      if (typeof value.path === "string" || typeof value.call === "string") {
        return this.resolve(value);
      }
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        result[key] = this.resolveDeep(item);
      }
      return result;
    }
    return value;
  }

  callFunction(name: string, args: Record<string, unknown>): unknown {
    const fn = this.catalog.functions.find((entry) => entry.name === name);
    if (!fn)
      throw new Error(
        `Function not found in catalog '${this.catalog.id}': ${name}`,
      );
    return fn.execute(args, this);
  }

  nested(relativePath: string): DataContext {
    return new DataContext(
      this.surface,
      resolvePath(relativePath, this.path),
      this.catalog,
    );
  }

  /**
   * Resolve a `{ path }` / `{ call }` chain as a function argument. A `{ call }` that is a known
   * catalog function is evaluated; a literal path whose value is a string starting with a known
   * function name and `(` is left alone (it is a string, not an expression).
   */
  resolveArgument(value: Dynamic): unknown {
    return this.resolve(value);
  }
}

/** `checks` rules → validation errors (each rule's condition resolved against the model). */
function checkErrors(
  component: Record<string, unknown>,
  context: DataContext,
): string[] {
  const checks = component.checks;
  if (!Array.isArray(checks)) return [];
  const errors: string[] = [];
  for (const rule of checks) {
    if (!isRecord(rule)) continue;
    let valid = true;
    try {
      valid = Boolean(context.resolve(rule.condition));
    } catch {
      valid = false;
    }
    if (!valid)
      errors.push(
        typeof rule.message === "string" ? rule.message : "Validation failed",
      );
  }
  return errors;
}

const LEAF_MARGIN = "8px";
const STANDARD_BORDER = "1px solid #ccc";
const STANDARD_RADIUS = "8px";

function mapJustify(value: unknown): CSSProperties["justifyContent"] {
  switch (value) {
    case "center":
      return "center";
    case "end":
      return "flex-end";
    case "spaceAround":
      return "space-around";
    case "spaceBetween":
      return "space-between";
    case "spaceEvenly":
      return "space-evenly";
    case "start":
      return "flex-start";
    case "stretch":
      return "stretch";
    default:
      return "flex-start";
  }
}

function mapAlign(value: unknown): CSSProperties["alignItems"] {
  switch (value) {
    case "start":
      return "flex-start";
    case "center":
      return "center";
    case "end":
      return "flex-end";
    case "stretch":
      return "stretch";
    default:
      return "stretch";
  }
}

const leafStyle: CSSProperties = {
  margin: LEAF_MARGIN,
  boxSizing: "border-box",
};
const containerStyle: CSSProperties = {
  margin: LEAF_MARGIN,
  padding: "16px",
  border: STANDARD_BORDER,
  borderRadius: STANDARD_RADIUS,
  boxSizing: "border-box",
};

type RenderContext = {
  surface: SurfaceState;
  context: DataContext;
  /** Same scope as `context`, with `{ call }` expressions evaluated for `checks` rules. */
  checkContext?: DataContext;
  catalog: Catalog;
  componentId: string;
  buildChild: (id: unknown, basePath?: string) => ReactNode;
  setValue: (binding: unknown, value: unknown) => void;
  dispatch: (action: unknown) => void;
};

function textOf(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function dynamicChildList(
  children: unknown,
  context: DataContext,
): Array<{ id: string; basePath?: string }> {
  if (Array.isArray(children)) {
    return children
      .map((item) => {
        if (typeof item === "string") return { id: item };
        if (isRecord(item) && typeof item.id === "string") {
          return {
            id: item.id,
            ...(typeof item.basePath === "string"
              ? { basePath: item.basePath }
              : {}),
          };
        }
        return null;
      })
      .filter(
        (item): item is { id: string; basePath?: string } => item !== null,
      );
  }
  if (
    isRecord(children) &&
    typeof children.componentId === "string" &&
    typeof children.path === "string"
  ) {
    const list = context.resolve({ path: children.path });
    if (!Array.isArray(list)) return [];
    const listContext = context.nested(children.path);
    return list.map((_, index) => ({
      id: children.componentId as string,
      basePath: listContext.nested(String(index)).path,
    }));
  }
  return [];
}

/**
 * One catalog component's renderer. Resolves bindings, wires setters back into the data model,
 * dispatches events and runs local `functionCall` actions.
 */
function renderComponent(
  name: string,
  component: Record<string, unknown>,
  rc: RenderContext,
): ReactNode {
  const { context } = rc;
  const resolve = (key: string) => context.resolve(component[key]);
  const validationErrors = checkErrors(component, rc.checkContext ?? context);
  const isValid = validationErrors.length === 0;
  const accessibility = isRecord(component.accessibility)
    ? component.accessibility
    : undefined;
  const labelText = accessibility
    ? textOf(context.resolve(accessibility.label))
    : "";
  const descriptionText = accessibility
    ? textOf(context.resolve(accessibility.description))
    : "";

  const runAction = (action: unknown) => {
    if (!isRecord(action)) return;
    if (isRecord(action.event) && typeof action.event.name === "string") {
      const rawContext = isRecord(action.event.context)
        ? action.event.context
        : {};
      const eventContext: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawContext)) {
        eventContext[key] = context.resolveArgument(value);
      }
      rc.dispatch({ name: action.event.name, context: eventContext });
      return;
    }
    if (isRecord(action.functionCall)) {
      const call = action.functionCall;
      if (typeof call.call !== "string") return;
      const args: Record<string, unknown> = {};
      if (isRecord(call.args)) {
        for (const [key, value] of Object.entries(call.args)) {
          args[key] = context.resolve(value);
        }
      }
      try {
        context.callFunction(call.call, args);
      } catch (error) {
        console.error("A2UI action function failed.", error);
      }
    }
  };

  const ariaLabel = labelText || undefined;
  const ariaDescription = descriptionText || undefined;

  switch (name) {
    case "Text": {
      const value = textOf(resolve("text"));
      const variant = asString(component.variant);
      if (variant === "h1")
        return createElement(
          "h1",
          {
            style: { ...leafStyle, display: "inline-block" },
            "aria-label": ariaLabel,
          },
          value,
        );
      if (variant === "h2")
        return createElement(
          "h2",
          {
            style: { ...leafStyle, display: "inline-block" },
            "aria-label": ariaLabel,
          },
          value,
        );
      if (variant === "h3")
        return createElement(
          "h3",
          {
            style: { ...leafStyle, display: "inline-block" },
            "aria-label": ariaLabel,
          },
          value,
        );
      if (variant === "h4")
        return createElement(
          "h4",
          {
            style: { ...leafStyle, display: "inline-block" },
            "aria-label": ariaLabel,
          },
          value,
        );
      if (variant === "h5")
        return createElement(
          "h5",
          {
            style: { ...leafStyle, display: "inline-block" },
            "aria-label": ariaLabel,
          },
          value,
        );
      if (variant === "caption")
        return createElement(
          "small",
          {
            style: {
              ...leafStyle,
              display: "inline-block",
              color: "#666",
              textAlign: "left",
            },
            "aria-label": ariaLabel,
          },
          value,
        );
      return createElement(
        "span",
        {
          style: { ...leafStyle, display: "inline-block" },
          "aria-label": ariaLabel,
        },
        value,
      );
    }
    case "Image": {
      const fit = asString(component.fit);
      const objectFit: CSSProperties["objectFit"] =
        fit === "scaleDown"
          ? "scale-down"
          : fit === "contain" ||
              fit === "cover" ||
              fit === "none" ||
              fit === "fill"
            ? fit
            : "fill";
      const style: CSSProperties = {
        ...leafStyle,
        objectFit,
        width: "100%",
        height: "auto",
        display: "block",
      };
      const variant = asString(component.variant);
      if (variant === "icon") {
        style.width = "24px";
        style.height = "24px";
      } else if (variant === "avatar") {
        style.width = "40px";
        style.height = "40px";
        style.borderRadius = "50%";
      } else if (variant === "smallFeature") style.maxWidth = "100px";
      else if (variant === "largeFeature") style.maxHeight = "400px";
      else if (variant === "header") {
        style.height = "200px";
        style.objectFit = "cover";
      }
      return createElement("img", {
        src: textOf(resolve("url")),
        alt: textOf(resolve("description")),
        style,
      });
    }
    case "Icon": {
      const raw = component.name;
      let iconName = "";
      if (typeof raw === "string") iconName = raw;
      else if (isRecord(raw) && typeof raw.path === "string")
        iconName = raw.path;
      else if (isRecord(raw) && typeof raw.svgPath === "string")
        iconName = raw.svgPath;
      return createElement(
        "span",
        {
          className: "material-symbols-outlined",
          "aria-hidden": "true",
          style: {
            ...leafStyle,
            fontSize: "24px",
            width: "24px",
            height: "24px",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          },
        },
        iconName,
      );
    }
    case "Video":
      return createElement("video", {
        src: textOf(resolve("url")),
        controls: true,
        style: { ...leafStyle, width: "100%", aspectRatio: "16/9" },
      });
    case "AudioPlayer": {
      const description = textOf(resolve("description"));
      return createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            width: "100%",
          },
        },
        description
          ? createElement(
              "span",
              { style: { fontSize: "12px", color: "#666" } },
              description,
            )
          : null,
        createElement("audio", {
          src: textOf(resolve("url")),
          controls: true,
          style: { ...leafStyle, width: "100%" },
        }),
      );
    }
    case "Row":
      return createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "row",
            justifyContent: mapJustify(component.justify),
            alignItems: mapAlign(component.align),
            width: "100%",
            margin: 0,
            padding: 0,
          },
        },
        dynamicChildList(component.children, context).map((child, index) =>
          createElement(
            "div",
            {
              key: `${child.id}-${index}`,
              style: { display: "contents" },
            },
            rc.buildChild(child.id, child.basePath),
          ),
        ),
      );
    case "Column":
      return createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            justifyContent: mapJustify(component.justify),
            alignItems: mapAlign(component.align),
            width: "100%",
            margin: 0,
            padding: 0,
          },
        },
        dynamicChildList(component.children, context).map((child, index) =>
          createElement(
            "div",
            {
              key: `${child.id}-${index}`,
              style: { display: "contents" },
            },
            rc.buildChild(child.id, child.basePath),
          ),
        ),
      );
    case "List": {
      const horizontal = component.direction === "horizontal";
      return createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: horizontal ? "row" : "column",
            alignItems: mapAlign(component.align),
            overflowX: horizontal ? "auto" : "hidden",
            overflowY: horizontal ? "hidden" : "auto",
            width: "100%",
            margin: 0,
            padding: 0,
          },
        },
        dynamicChildList(component.children, context).map((child, index) =>
          createElement(
            "div",
            {
              key: `${child.id}-${index}`,
              style: { display: "contents" },
            },
            rc.buildChild(child.id, child.basePath),
          ),
        ),
      );
    }
    case "Card":
      return createElement(
        "div",
        {
          style: {
            ...containerStyle,
            backgroundColor: "#fff",
            boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
            width: "100%",
          },
        },
        rc.buildChild(component.child),
      );
    case "Tabs": {
      const tabs = Array.isArray(component.tabs) ? component.tabs : [];
      return createElement(TabsView, {
        tabs,
        context,
        buildChild: rc.buildChild,
        key: rc.componentId,
      });
    }
    case "Divider": {
      const vertical = component.axis === "vertical";
      const style: CSSProperties = {
        margin: LEAF_MARGIN,
        border: "none",
        backgroundColor: "#ccc",
        width: vertical ? "1px" : "100%",
        height: vertical ? "100%" : "1px",
      };
      return createElement("div", {
        role: "separator",
        "aria-orientation": vertical ? "vertical" : "horizontal",
        style,
      });
    }
    case "Modal":
      return createElement(ModalView, {
        trigger: component.trigger,
        content: component.content,
        buildChild: rc.buildChild,
        key: rc.componentId,
      });
    case "Button":
      return createElement(
        "div",
        { style: { display: "contents" } },
        createElement(
          "button",
          {
            type: "button",
            style: {
              margin: LEAF_MARGIN,
              padding: "8px 16px",
              cursor: isValid ? "pointer" : "not-allowed",
              border:
                component.variant === "borderless" ? "none" : "1px solid #ccc",
              backgroundColor:
                component.variant === "primary"
                  ? "var(--a2ui-primary-color, #007bff)"
                  : component.variant === "borderless"
                    ? "transparent"
                    : "#fff",
              color: component.variant === "primary" ? "#fff" : "inherit",
              borderRadius: "4px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              boxSizing: "border-box",
              opacity: isValid ? 1 : 0.5,
            },
            onClick: () => {
              if (isValid) runAction(component.action);
            },
            disabled: !isValid,
            "aria-label": ariaLabel,
            "aria-description": ariaDescription,
          },
          rc.buildChild(component.child),
        ),
        validationErrors.length > 0
          ? createElement(
              "span",
              {
                role: "alert",
                style: { display: "block", fontSize: "12px", color: "red" },
              },
              validationErrors[0],
            )
          : null,
      );
    case "TextField":
      return createElement(TextFieldView, {
        component,
        context,
        setValue: rc.setValue,
        validationErrors,
        ariaLabel,
        ariaDescription,
        key: rc.componentId,
      });
    case "CheckBox":
      return createElement(CheckBoxView, {
        component,
        context,
        setValue: rc.setValue,
        validationErrors,
        ariaLabel,
        ariaDescription,
        key: rc.componentId,
      });
    case "ChoicePicker":
      return createElement(ChoicePickerView, {
        component,
        context,
        setValue: rc.setValue,
        validationErrors,
        ariaLabel,
        ariaDescription,
        key: rc.componentId,
      });
    case "Slider":
      return createElement(SliderView, {
        component,
        context,
        setValue: rc.setValue,
        ariaLabel,
        key: rc.componentId,
      });
    case "DateTimeInput":
      return createElement(DateTimeInputView, {
        component,
        context,
        setValue: rc.setValue,
        validationErrors,
        ariaLabel,
        key: rc.componentId,
      });
    default:
      return null;
  }
}

function TabsView({
  tabs,
  context,
  buildChild,
}: {
  tabs: unknown[];
  context: DataContext;
  buildChild: RenderContext["buildChild"];
}) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const active = tabs[selectedIndex] as
    | { title?: unknown; child?: unknown }
    | undefined;
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        width: "100%",
        margin: LEAF_MARGIN,
      },
    },
    createElement(
      "div",
      {
        role: "tablist",
        style: {
          display: "flex",
          borderBottom: "1px solid #ccc",
          marginBottom: "8px",
        },
      },
      tabs.map((tab, index) => {
        const record = isRecord(tab) ? tab : {};
        const title = textOf(context.resolve(record.title));
        return createElement(
          "button",
          {
            key: index,
            type: "button",
            role: "tab",
            "aria-selected": selectedIndex === index,
            onClick: () => setSelectedIndex(index),
            style: {
              padding: "8px 16px",
              border: "none",
              background: "none",
              borderBottom:
                selectedIndex === index
                  ? "2px solid var(--a2ui-primary-color, #007bff)"
                  : "none",
              fontWeight: selectedIndex === index ? "bold" : "normal",
              cursor: "pointer",
              color:
                selectedIndex === index
                  ? "var(--a2ui-primary-color, #007bff)"
                  : "inherit",
            },
          },
          title,
        );
      }),
    ),
    createElement(
      "div",
      { role: "tabpanel", style: { flex: 1 } },
      active ? buildChild(active.child) : null,
    ),
  );
}

function ModalView({
  trigger,
  content,
  buildChild,
}: {
  trigger: unknown;
  content: unknown;
  buildChild: RenderContext["buildChild"];
}) {
  const [open, setOpen] = useState(false);
  return createElement(
    "div",
    { style: { display: "contents" } },
    createElement(
      "div",
      { style: { display: "inline-block" }, onClick: () => setOpen(true) },
      buildChild(trigger),
    ),
    open
      ? createElement(
          "div",
          {
            style: {
              position: "fixed",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: "rgba(0,0,0,0.5)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 1000,
            },
            onClick: () => setOpen(false),
          },
          createElement(
            "div",
            {
              role: "dialog",
              "aria-modal": "true",
              style: {
                backgroundColor: "#fff",
                padding: "24px",
                borderRadius: "8px",
                maxWidth: "90%",
                maxHeight: "90%",
                overflow: "auto",
                display: "flex",
                flexDirection: "column",
              },
              onClick: (event: { stopPropagation: () => void }) =>
                event.stopPropagation(),
            },
            createElement(
              "div",
              { style: { display: "flex", justifyContent: "flex-end" } },
              createElement(
                "button",
                {
                  type: "button",
                  "aria-label": "Close dialog",
                  onClick: () => setOpen(false),
                  style: {
                    border: "none",
                    background: "none",
                    fontSize: "20px",
                    cursor: "pointer",
                    padding: "4px",
                  },
                },
                "x",
              ),
            ),
            createElement("div", { style: { flex: 1 } }, buildChild(content)),
          ),
        )
      : null,
  );
}

function TextFieldView({
  component,
  context,
  setValue,
  validationErrors,
  ariaLabel,
  ariaDescription,
}: {
  component: Record<string, unknown>;
  context: DataContext;
  setValue: (binding: unknown, value: unknown) => void;
  validationErrors: string[];
  ariaLabel?: string;
  ariaDescription?: string;
}) {
  const variant = asString(component.variant);
  const isLong = variant === "longText";
  const type =
    variant === "number"
      ? "number"
      : variant === "obscured"
        ? "password"
        : "text";
  const value = textOf(context.resolve(component.value));
  const label = textOf(context.resolve(component.label));
  const fieldId = useId();
  const style: CSSProperties = {
    padding: "8px",
    width: "100%",
    border: validationErrors.length > 0 ? "1px solid red" : STANDARD_BORDER,
    borderRadius: STANDARD_RADIUS,
    boxSizing: "border-box",
  };
  const onChange = (event: { target: { value: string } }) => {
    setValue(component.value, event.target.value);
  };
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        width: "100%",
        margin: LEAF_MARGIN,
      },
    },
    label
      ? createElement(
          "label",
          { htmlFor: fieldId, style: { fontSize: "14px", fontWeight: "bold" } },
          label,
        )
      : null,
    isLong
      ? createElement("textarea", {
          id: fieldId,
          style,
          value,
          onChange,
          "aria-label": ariaLabel,
          "aria-description": ariaDescription,
        })
      : createElement("input", {
          id: fieldId,
          type,
          style,
          value,
          onChange,
          "aria-label": ariaLabel,
          "aria-description": ariaDescription,
        }),
    validationErrors.length > 0
      ? createElement(
          "span",
          { role: "alert", style: { fontSize: "12px", color: "red" } },
          validationErrors[0],
        )
      : null,
  );
}

function CheckBoxView({
  component,
  context,
  setValue,
  validationErrors,
  ariaLabel,
  ariaDescription,
}: {
  component: Record<string, unknown>;
  context: DataContext;
  setValue: (binding: unknown, value: unknown) => void;
  validationErrors: string[];
  ariaLabel?: string;
  ariaDescription?: string;
}) {
  const checked = Boolean(context.resolve(component.value));
  const label = textOf(context.resolve(component.label));
  const fieldId = useId();
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        margin: LEAF_MARGIN,
      },
    },
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "8px" } },
      createElement("input", {
        id: fieldId,
        type: "checkbox",
        checked,
        "aria-label": ariaLabel ?? (label || undefined),
        "aria-description": ariaDescription,
        onChange: (event: { target: { checked: boolean } }) => {
          setValue(component.value, event.target.checked);
        },
        style: {
          cursor: "pointer",
          outline: validationErrors.length > 0 ? "1px solid red" : "none",
        },
      }),
      label
        ? createElement(
            "label",
            {
              htmlFor: fieldId,
              style: {
                cursor: "pointer",
                color: validationErrors.length > 0 ? "red" : "inherit",
              },
            },
            label,
          )
        : null,
    ),
    validationErrors.length > 0
      ? createElement(
          "span",
          {
            role: "alert",
            style: { fontSize: "12px", color: "red", marginTop: "4px" },
          },
          validationErrors[0],
        )
      : null,
  );
}

function SliderView({
  component,
  context,
  setValue,
  ariaLabel,
}: {
  component: Record<string, unknown>;
  context: DataContext;
  setValue: (binding: unknown, value: unknown) => void;
  ariaLabel?: string;
}) {
  const value = Number(context.resolve(component.value) ?? 0);
  const min = typeof component.min === "number" ? component.min : 0;
  const max = typeof component.max === "number" ? component.max : 100;
  const step = typeof component.step === "number" ? component.step : undefined;
  const label = textOf(context.resolve(component.label));
  const fieldId = useId();
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        margin: LEAF_MARGIN,
        width: "100%",
      },
    },
    createElement(
      "div",
      { style: { display: "flex", justifyContent: "space-between" } },
      label
        ? createElement(
            "label",
            {
              htmlFor: fieldId,
              style: { fontSize: "14px", fontWeight: "bold" },
            },
            label,
          )
        : null,
      createElement(
        "span",
        { style: { fontSize: "12px", color: "#666" } },
        String(value),
      ),
    ),
    createElement("input", {
      id: fieldId,
      type: "range",
      min,
      max,
      step,
      value,
      "aria-label": ariaLabel ?? (label || undefined),
      onChange: (event: { target: { value: string } }) => {
        setValue(component.value, Number(event.target.value));
      },
      style: { width: "100%", cursor: "pointer" },
    }),
  );
}

function DateTimeInputView({
  component,
  context,
  setValue,
  validationErrors,
  ariaLabel,
}: {
  component: Record<string, unknown>;
  context: DataContext;
  setValue: (binding: unknown, value: unknown) => void;
  validationErrors: string[];
  ariaLabel?: string;
}) {
  const enableDate = Boolean(component.enableDate);
  const enableTime = Boolean(component.enableTime);
  const type =
    enableDate && !enableTime
      ? "date"
      : !enableDate && enableTime
        ? "time"
        : "datetime-local";
  const label = textOf(context.resolve(component.label));
  const value = textOf(context.resolve(component.value));
  const fieldId = useId();
  const resolvedMin = context.resolve(component.min);
  const resolvedMax = context.resolve(component.max);
  const min = typeof resolvedMin === "string" ? resolvedMin : undefined;
  const max = typeof resolvedMax === "string" ? resolvedMax : undefined;
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        width: "100%",
        margin: LEAF_MARGIN,
      },
    },
    label
      ? createElement(
          "label",
          { htmlFor: fieldId, style: { fontSize: "14px", fontWeight: "bold" } },
          label,
        )
      : null,
    createElement("input", {
      id: fieldId,
      type,
      style: {
        padding: "8px",
        width: "100%",
        border: validationErrors.length > 0 ? "1px solid red" : STANDARD_BORDER,
        borderRadius: STANDARD_RADIUS,
        boxSizing: "border-box",
      },
      value,
      min,
      max,
      "aria-label": ariaLabel ?? (label || undefined),
      onChange: (event: { target: { value: string } }) => {
        setValue(component.value, event.target.value);
      },
    }),
    validationErrors.length > 0
      ? createElement(
          "span",
          { role: "alert", style: { fontSize: "12px", color: "red" } },
          validationErrors[0],
        )
      : null,
  );
}

function ChoicePickerView({
  component,
  context,
  setValue,
  validationErrors,
  ariaLabel,
  ariaDescription,
}: {
  component: Record<string, unknown>;
  context: DataContext;
  setValue: (binding: unknown, value: unknown) => void;
  validationErrors: string[];
  ariaLabel?: string;
  ariaDescription?: string;
}) {
  const [filter, setFilter] = useState("");
  const filterId = useId();
  const resolvedValue = context.resolve(component.value);
  const values = Array.isArray(resolvedValue)
    ? resolvedValue.filter((item): item is string => typeof item === "string")
    : [];
  const mutuallyExclusive = component.variant === "mutuallyExclusive";
  const options = (Array.isArray(component.options) ? component.options : [])
    .map((option) => {
      if (!isRecord(option)) return null;
      return {
        label: textOf(context.resolve(option.label)),
        value: asString(option.value),
      };
    })
    .filter(
      (option): option is { label: string; value: string } => option !== null,
    );
  const visibleOptions =
    component.filterable && filter
      ? options.filter((option) =>
          option.label.toLowerCase().includes(filter.toLowerCase()),
        )
      : options;
  const toggle = (value: string) => {
    if (mutuallyExclusive) {
      setValue(component.value, [value]);
    } else {
      setValue(
        component.value,
        values.includes(value)
          ? values.filter((entry) => entry !== value)
          : [...values, value],
      );
    }
  };
  const label = textOf(context.resolve(component.label));
  const chips = component.displayStyle === "chips";
  return createElement(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        margin: LEAF_MARGIN,
        width: "100%",
      },
    },
    label
      ? createElement("strong", { style: { fontSize: "14px" } }, label)
      : null,
    component.filterable
      ? createElement("input", {
          id: filterId,
          type: "text",
          placeholder: "Filter options...",
          "aria-label": `Filter ${label || "options"}`,
          value: filter,
          onChange: (event: { target: { value: string } }) =>
            setFilter(event.target.value),
          style: {
            padding: "4px 8px",
            border: STANDARD_BORDER,
            borderRadius: STANDARD_RADIUS,
          },
        })
      : null,
    createElement(
      "div",
      {
        role: mutuallyExclusive ? "radiogroup" : "group",
        "aria-label": ariaLabel ?? (label || undefined),
        "aria-description": ariaDescription,
        style: {
          display: "flex",
          flexDirection: chips ? "row" : "column",
          flexWrap: chips ? "wrap" : "nowrap",
          gap: "8px",
        },
      },
      visibleOptions.map((option, index) => {
        const selected = values.includes(option.value);
        if (chips) {
          return createElement(
            "button",
            {
              key: index,
              type: "button",
              "aria-pressed": selected,
              onClick: () => toggle(option.value),
              style: {
                padding: "4px 12px",
                borderRadius: "16px",
                border: selected
                  ? "1px solid var(--a2ui-primary-color, #007bff)"
                  : STANDARD_BORDER,
                backgroundColor: selected
                  ? "var(--a2ui-primary-color, #007bff)"
                  : "#fff",
                color: selected ? "#fff" : "inherit",
                cursor: "pointer",
                fontSize: "12px",
              },
            },
            option.label,
          );
        }
        return createElement(
          "label",
          {
            key: index,
            style: {
              display: "flex",
              alignItems: "center",
              gap: "8px",
              cursor: "pointer",
            },
          },
          createElement("input", {
            type: mutuallyExclusive ? "radio" : "checkbox",
            checked: selected,
            onChange: () => toggle(option.value),
          }),
          createElement("span", { style: { fontSize: "14px" } }, option.label),
        );
      }),
    ),
    validationErrors.length > 0
      ? createElement(
          "span",
          { role: "alert", style: { fontSize: "12px", color: "red" } },
          validationErrors[0],
        )
      : null,
  );
}

function makeStore(
  catalog: Catalog,
  onActionRef: { current?: (action: A2UIClientEventMessage) => void },
): A2UIStore {
  let surfaces = new Map<string, SurfaceState>();
  let version = 0;
  let error: string | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const store: A2UIStore = {
    catalog,
    getError: () => error,
    getVersion: () => version,
    notify: emit,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSurface: (surfaceId) => surfaces.get(surfaceId),
    dispatch: (message) => {
      onActionRef.current?.(message);
    },
    clearSurfaces: () => {
      surfaces = new Map();
      error = null;
      emit();
    },
    processMessages: (messages) => {
      try {
        for (const message of messages) {
          if (message.createSurface) {
            const { surfaceId, sendDataModel } = message.createSurface;
            if (surfaces.has(surfaceId)) continue;
            surfaces.set(surfaceId, {
              id: surfaceId,
              components: new Map(),
              model: {},
              sendDataModel: Boolean(sendDataModel),
            });
            continue;
          }
          if (message.deleteSurface) {
            surfaces.delete(message.deleteSurface.surfaceId);
            continue;
          }
          if (message.updateComponents) {
            const { surfaceId, components } = message.updateComponents;
            const surface = surfaces.get(surfaceId);
            if (!surface)
              throw new Error(`Surface not found for message: ${surfaceId}`);
            for (const component of components) {
              const id = typeof component.id === "string" ? component.id : "";
              if (!id) throw new Error("A component is missing an 'id'.");
              const { id: _id, ...properties } = component;
              surface.components.set(id, properties);
            }
            continue;
          }
          if (message.updateDataModel) {
            const { surfaceId, path, value } = message.updateDataModel;
            const surface = surfaces.get(surfaceId);
            if (!surface)
              throw new Error(`Surface not found for message: ${surfaceId}`);
            setAt(surface.model, path || "/", value);
          }
        }
        error = null;
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        console.warn("[A2UI] processMessages error:", caught);
      }
      emit();
    },
  };
  return store;
}

export function A2UIProvider({
  children,
  onAction,
  catalog,
}: {
  catalog?: Catalog;
  onAction?: (action: A2UIClientEventMessage) => void;
  children: ReactNode;
}) {
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const storeRef = useRef<A2UIStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = makeStore(catalog ?? basicCatalog, onActionRef);
  }
  // Keep the catalog current without resetting surfaces when a caller swaps it.
  const store = storeRef.current;
  if (catalog) {
    (store as { catalog: Catalog }).catalog = catalog;
  }
  return createElement(A2UIContext.Provider, { value: store }, children);
}

export function useA2UIActions(): {
  processMessages: (messages: ServerToClientMessage[]) => void;
} {
  const context = useContext(A2UIContext);
  const processMessages = useCallback(
    (messages: ServerToClientMessage[]) => context?.processMessages(messages),
    [context],
  );
  return { processMessages };
}

export function useA2UIState(): { version: number } {
  const context = useContext(A2UIContext);
  const version = useSyncExternalStore(
    context?.subscribe ?? (() => () => {}),
    context?.getVersion ?? (() => 0),
    () => 0,
  );
  return { version };
}

export function useA2UIError(): string | null {
  const context = useContext(A2UIContext);
  const version = useSyncExternalStore(
    context?.subscribe ?? (() => () => {}),
    context?.getVersion ?? (() => 0),
    () => 0,
  );
  void version;
  return context?.getError() ?? null;
}

/**
 * A stable component boundary for one catalog component. `render` is rebuilt on every surface
 * render, but the boundary keeps the element's key and position, so child hooks (useId, useState)
 * survive data-model updates.
 */
function ComponentSlot({
  type,
  render,
}: {
  type: string;
  render: () => ReactNode;
}) {
  return createElement(
    "div",
    { "data-orbo-a2ui": type, style: { display: "contents" } },
    render(),
  );
}

export function A2UIRenderer({ surfaceId }: { surfaceId: string }) {
  const store = useContext(A2UIContext);
  const version = useSyncExternalStore(
    store?.subscribe ?? (() => () => {}),
    store?.getVersion ?? (() => 0),
    () => 0,
  );
  void version;
  if (!store) return null;
  const surface = store.getSurface(surfaceId);
  if (!surface) return null;

  const renderNode = (id: string, basePath: string, key: string): ReactNode => {
    const component = surface.components.get(id);
    if (!component) return null;
    const type =
      typeof component.component === "string" ? component.component : "";
    // A component is keyed by its identity so its hooks (useId/useState) stay with it as the
    // surface re-renders; `renderComponent` dispatches to per-component views below.
    const context = new DataContext(surface, basePath, store.catalog, true);
    const checkContext = context;
    const setValue = (binding: unknown, value: unknown) => {
      if (isRecord(binding) && typeof binding.path === "string") {
        context.set(binding.path, value);
        store.notify();
      }
    };
    const buildChild = (
      childId: unknown,
      childBasePath?: string,
    ): ReactNode => {
      if (typeof childId !== "string") return null;
      return renderNode(
        childId,
        childBasePath ?? basePath,
        `${key}-${childId}`,
      );
    };
    const dispatch = (action: unknown) => {
      if (!isRecord(action) || typeof action.name !== "string") return;
      store.dispatch({
        userAction: {
          name: action.name,
          surfaceId,
          sourceComponentId: id,
          context: isRecord(action.context) ? action.context : {},
        },
      });
    };
    const renderContext: RenderContext = {
      surface,
      context,
      checkContext,
      catalog: store.catalog,
      componentId: id,
      buildChild,
      setValue,
      dispatch,
    };
    // One wrapper element per component, keyed by its id so React keeps its hook state across
    // re-renders of the surface.
    return createElement(ComponentSlot, {
      key,
      type,
      render: () => renderComponent(type, component, renderContext),
    });
  };
  const rootId = surface.components.has("root")
    ? "root"
    : (surface.components.keys().next().value as string | undefined);
  if (!rootId) return null;
  return createElement(
    "div",
    { "data-surface-id": surfaceId },
    renderNode(rootId, "/", surfaceId),
  );
}

/** The basic catalog's declarative components, matching the retired renderer's names. */
const BASIC_COMPONENT_NAMES = [
  "Text",
  "Image",
  "Icon",
  "Video",
  "AudioPlayer",
  "Row",
  "Column",
  "List",
  "Card",
  "Tabs",
  "Divider",
  "Modal",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
] as const;

const basicComponents: ReactComponentImplementation[] =
  BASIC_COMPONENT_NAMES.map((name) => ({ name, render: () => null }));

/**
 * The basic function library (`add`, `equals`, `formatString`, `required`, …). Implementations
 * mirror `@a2ui/web_core/v0_9/basic_catalog`; `formatDate` supports `ISO` and passes through to
 * `Intl.DateTimeFormat`-free ISO strings otherwise.
 */
function coerceToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function numberArg(value: unknown): number {
  const number = Number(value);
  return Number.isNaN(number) ? NaN : number;
}

function basicFunction(
  name: string,
  execute: (args: Record<string, unknown>, context: DataContext) => unknown,
): CatalogFunction {
  return { name, execute };
}

const basicFunctions: CatalogFunction[] = [
  basicFunction("add", (args) => numberArg(args.a) + numberArg(args.b)),
  basicFunction("subtract", (args) => numberArg(args.a) - numberArg(args.b)),
  basicFunction("multiply", (args) => numberArg(args.a) * numberArg(args.b)),
  basicFunction("divide", (args) => {
    const a = args.a;
    const b = args.b;
    if (a === undefined || a === null || b === undefined || b === null)
      return NaN;
    const numA = Number(a);
    const numB = Number(b);
    if (Number.isNaN(numA) || Number.isNaN(numB)) return NaN;
    if (numB === 0) return Infinity;
    return numA / numB;
  }),
  basicFunction("equals", (args) => args.a === args.b),
  basicFunction("not_equals", (args) => args.a !== args.b),
  basicFunction(
    "greater_than",
    (args) => numberArg(args.a) > numberArg(args.b),
  ),
  basicFunction("less_than", (args) => numberArg(args.a) < numberArg(args.b)),
  basicFunction(
    "and",
    (args) =>
      Array.isArray(args.values) &&
      args.values.every((value) => Boolean(value)),
  ),
  basicFunction(
    "or",
    (args) =>
      Array.isArray(args.values) && args.values.some((value) => Boolean(value)),
  ),
  basicFunction("not", (args) => !args.value),
  basicFunction("contains", (args) =>
    String(args.string ?? "").includes(String(args.substring ?? "")),
  ),
  basicFunction("starts_with", (args) =>
    String(args.string ?? "").startsWith(String(args.prefix ?? "")),
  ),
  basicFunction("ends_with", (args) =>
    String(args.string ?? "").endsWith(String(args.suffix ?? "")),
  ),
  basicFunction("required", (args) => {
    const value = args.value;
    if (value === null || value === undefined) return false;
    if (typeof value === "string" && value === "") return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return true;
  }),
  basicFunction("regex", (args) =>
    new RegExp(String(args.pattern ?? "")).test(String(args.value ?? "")),
  ),
  basicFunction("length", (args) => {
    const value = args.value;
    const length =
      typeof value === "string" || Array.isArray(value) ? value.length : 0;
    const min = args.min === undefined ? undefined : Number(args.min);
    const max = args.max === undefined ? undefined : Number(args.max);
    if (min !== undefined && !Number.isNaN(min) && length < min) return false;
    if (max !== undefined && !Number.isNaN(max) && length > max) return false;
    return true;
  }),
  basicFunction("numeric", (args) => {
    const value = Number(args.value);
    if (Number.isNaN(value)) return false;
    const min = args.min === undefined ? undefined : Number(args.min);
    const max = args.max === undefined ? undefined : Number(args.max);
    if (min !== undefined && !Number.isNaN(min) && value < min) return false;
    if (max !== undefined && !Number.isNaN(max) && value > max) return false;
    return true;
  }),
  basicFunction("email", (args) =>
    /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(
      String(args.value ?? ""),
    ),
  ),
  basicFunction("formatString", (args, context) => {
    const template = String(args.value ?? "");
    if (!template.includes("${")) return template;
    return template.replace(/\$\{([^}]*)\}/g, (_, expression: string) => {
      const trimmed = expression.trim();
      const binding = context.resolve({ path: trimmed });
      if (binding !== undefined) return coerceToString(binding);
      return coerceToString(trimmed);
    });
  }),
  basicFunction("formatNumber", (args) => {
    const value = Number(args.value);
    if (Number.isNaN(value)) return "";
    const decimals =
      args.decimals === undefined ? undefined : Number(args.decimals);
    try {
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: args.grouping !== false,
      }).format(value);
    } catch {
      return decimals !== undefined ? value.toFixed(decimals) : String(value);
    }
  }),
  basicFunction("formatCurrency", (args) => {
    const value = Number(args.value);
    if (Number.isNaN(value)) return "";
    const decimals =
      args.decimals === undefined ? undefined : Number(args.decimals);
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: String(args.currency ?? "USD"),
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: args.grouping !== false,
      }).format(value);
    } catch {
      return value.toFixed(decimals ?? 2);
    }
  }),
  basicFunction("formatDate", (args) => {
    if (!args.value) return "";
    const date = new Date(String(args.value));
    if (Number.isNaN(date.getTime())) return "";
    if (args.format === "ISO") return date.toISOString();
    return date.toISOString();
  }),
  basicFunction("pluralize", (args) => {
    const value = Number(args.value);
    try {
      const rule = new Intl.PluralRules().select(value);
      const form = args[rule];
      if (typeof form === "string") return form;
    } catch {
      // Fall through to `other`.
    }
    return String(args.other ?? "");
  }),
  basicFunction("openUrl", (args) => {
    if (typeof args.url !== "string" || typeof window === "undefined")
      return undefined;
    try {
      const base =
        typeof window.location !== "undefined"
          ? window.location.href
          : undefined;
      const url = base ? new URL(args.url, base) : new URL(args.url);
      if (url.protocol !== "https:" && url.protocol !== "http:")
        return undefined;
      window.open(url.href, "_blank", "noopener,noreferrer");
    } catch {
      // Invalid URL: the expression layer treats this as no-op.
    }
    return undefined;
  }),
];

export const basicCatalog = new Catalog(
  "https://a2ui.org/specification/v0_9/basic_catalog.json",
  basicComponents,
  basicFunctions,
);

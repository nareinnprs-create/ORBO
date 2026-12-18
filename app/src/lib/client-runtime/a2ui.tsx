/**
 * Wave 3 module 7 — client-runtime (a2ui shim).
 *
 * The in-repo replacement for the retired A2UI renderer package's React surface. ORBO runs its
 * runtime with A2UI disabled (`a2uiEnabled: false` in `copilot-layer/runtime-http.ts`), so this
 * shim is deliberately small: it renders the v0.9 basic catalog's declarative components
 * (Text, Column, Card, Button, TextField), resolves `{ path }` data bindings against the surface's
 * data model, and reports an action's context from the live (edited) model. The catalog shape and
 * hook names are the ones the app already uses.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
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
  createSurface?: { surfaceId: string; catalogId: string };
  updateComponents?: {
    surfaceId: string;
    components: Record<string, unknown>[];
  };
  updateDataModel?: { surfaceId: string; path?: string; value?: unknown };
};

export type ReactComponentImplementation = {
  name: string;
  render: (props: Record<string, unknown>) => ReactNode;
};

export class Catalog {
  readonly components: Map<string, ReactComponentImplementation>;
  readonly functions: unknown[];
  readonly themeSchema: unknown;
  constructor(
    readonly id: string,
    components: ReactComponentImplementation[] = [],
    functions: unknown[] = [],
    themeSchema: unknown = undefined,
  ) {
    this.components = new Map(
      components.map((component) => [component.name, component]),
    );
    this.functions = functions;
    this.themeSchema = themeSchema;
  }
}

type Binding = { path?: string; literal?: unknown; literalString?: unknown };

/** Resolve a `{ path }` binding against the surface data model. */
function resolveValue(
  binding: unknown,
  model: Record<string, unknown>,
): unknown {
  if (binding && typeof binding === "object" && "path" in binding) {
    const path = String((binding as Binding).path ?? "");
    const segments = path.split("/").filter(Boolean);
    let current: unknown = model;
    for (const segment of segments) {
      if (current && typeof current === "object") {
        current = (current as Record<string, unknown>)[segment];
      } else {
        return undefined;
      }
    }
    return current;
  }
  if (binding && typeof binding === "object" && "literalString" in binding) {
    return (binding as Binding).literalString;
  }
  if (binding && typeof binding === "object" && "literal" in binding) {
    return (binding as Binding).literal;
  }
  return binding;
}

type SurfaceState = {
  components: Record<string, unknown>[];
  model: Record<string, unknown>;
};

type A2UIContextValue = {
  processMessages: (messages: ServerToClientMessage[]) => void;
  surfaces: Map<string, SurfaceState>;
  catalog?: Catalog;
  onAction?: (action: A2UIClientEventMessage) => void;
};

const A2UIContext = createContext<A2UIContextValue | null>(null);

export function A2UIProvider({
  children,
  onAction,
  catalog,
}: {
  catalog?: Catalog;
  onAction?: (action: A2UIClientEventMessage) => void;
  children: ReactNode;
}) {
  const [surfaces, setSurfaces] = useState<Map<string, SurfaceState>>(
    () => new Map(),
  );
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const processMessages = useCallback((messages: ServerToClientMessage[]) => {
    setSurfaces((previous) => {
      const next = new Map(previous);
      for (const message of messages) {
        const surfaceId =
          message.createSurface?.surfaceId ??
          message.updateComponents?.surfaceId ??
          message.updateDataModel?.surfaceId;
        if (!surfaceId) continue;
        const current = next.get(surfaceId) ?? { components: [], model: {} };
        if (message.createSurface) {
          next.set(surfaceId, {
            components: current.components,
            model: current.model,
          });
        }
        if (message.updateComponents) {
          const components = [...current.components];
          for (const component of message.updateComponents.components) {
            const id = String(component.id ?? "");
            const index = components.findIndex(
              (entry) => String(entry.id) === id,
            );
            if (index === -1) components.push(component);
            else components[index] = component;
          }
          next.set(surfaceId, { components, model: current.model });
        }
        if (message.updateDataModel) {
          const path = message.updateDataModel.path ?? "/";
          const value = message.updateDataModel.value;
          let model = current.model;
          if (
            path === "/" &&
            value &&
            typeof value === "object" &&
            !Array.isArray(value)
          ) {
            model = { ...(value as Record<string, unknown>) };
          } else {
            const segments = path.split("/").filter(Boolean);
            model = structuredClone(current.model);
            let target: Record<string, unknown> = model;
            for (const segment of segments.slice(0, -1)) {
              const next = target[segment];
              if (!next || typeof next !== "object") target[segment] = {};
              target = target[segment] as Record<string, unknown>;
            }
            const last = segments[segments.length - 1];
            if (last) target[last] = value;
          }
          next.set(surfaceId, { components: current.components, model });
        }
      }
      return next;
    });
  }, []);
  const value = useMemo<A2UIContextValue>(
    () => ({
      processMessages,
      surfaces,
      ...(catalog ? { catalog } : {}),
      onAction: (action) => onActionRef.current?.(action),
    }),
    [processMessages, surfaces, catalog],
  );
  return <A2UIContext.Provider value={value}>{children}</A2UIContext.Provider>;
}
export function useA2UIActions(): {
  processMessages: (messages: ServerToClientMessage[]) => void;
} {
  const context = useContext(A2UIContext);
  return { processMessages: context?.processMessages ?? (() => {}) };
}

export function A2UIRenderer({ surfaceId }: { surfaceId: string }) {
  const context = useContext(A2UIContext);
  const surface = context?.surfaces.get(surfaceId);
  if (!context || !surface) return null;
  const model = surface.model;
  const byId = new Map(
    surface.components.map((component) => [
      String(component.id ?? ""),
      component,
    ]),
  );
  const setModelValue = (path: string, value: unknown) => {
    context.processMessages([
      { version: "v0.9", updateDataModel: { surfaceId, path, value } },
    ]);
  };
  const renderNode = (id: string, key: string): ReactNode => {
    const component = byId.get(id);
    if (!component) return null;
    const type = String(component.component ?? "");
    const child = (childId: unknown, childKey: string) =>
      typeof childId === "string" ? renderNode(childId, childKey) : null;
    const children = (value: unknown) =>
      Array.isArray(value)
        ? value.map((childId, index) =>
            renderNode(String(childId), `${key}-${index}`),
          )
        : null;
    // Every basic component is branded by the catalog (a stable `data-orbo-a2ui` hook for the
    // theme), so the wrapper here mirrors what `a2ui.tsx`'s `branded()` catalog supplies.
    const branded = (body: ReactNode) => (
      <div data-orbo-a2ui={type} key={key} style={{ display: "contents" }}>
        {body}
      </div>
    );
    switch (type) {
      case "Text": {
        const value = resolveValue(component.text, model);
        return branded(<span>{String(value ?? "")}</span>);
      }
      case "Column":
        return branded(<div>{children(component.children)}</div>);
      case "Card":
        return branded(<div>{child(component.child, `${key}-child`)}</div>);
      case "Button": {
        const action = component.action as
          | { event?: { name?: string; context?: Record<string, unknown> } }
          | undefined;
        return branded(
          <button
            onClick={() => {
              const event = action?.event;
              if (!event?.name) return;
              const contextValues: Record<string, unknown> = {};
              for (const [name, binding] of Object.entries(
                event.context ?? {},
              )) {
                contextValues[name] = resolveValue(binding, model);
              }
              context.onAction?.({
                userAction: {
                  name: event.name,
                  surfaceId,
                  sourceComponentId: id,
                  context: contextValues,
                },
              });
            }}
            type="button"
          >
            {child(component.child, `${key}-child`)}
          </button>,
        );
      }
      case "TextField": {
        const binding = component.value as Binding | undefined;
        const value = resolveValue(binding, model);
        const label = String(resolveValue(component.label, model) ?? "");
        return branded(
          <label>
            {label}
            <input
              aria-label={label}
              onChange={(event) => {
                if (binding?.path)
                  setModelValue(binding.path, event.target.value);
              }}
              value={typeof value === "string" ? value : ""}
            />
          </label>,
        );
      }
      default:
        return branded(
          <div>
            {child(component.child, `${key}-child`)}
            {children(component.children)}
          </div>,
        );
    }
  };
  const root =
    surface.components.find((component) => component.id === "root") ??
    surface.components[0];
  if (!root) return null;
  return <>{renderNode(String(root.id ?? ""), surfaceId)}</>;
}

const basicComponents: ReactComponentImplementation[] = [
  { name: "Text", render: () => null },
  { name: "Column", render: () => null },
  { name: "Card", render: () => null },
  { name: "Button", render: () => null },
  { name: "TextField", render: () => null },
];

export const basicCatalog = new Catalog(
  "https://a2ui.org/specification/v0.9/basic_catalog.json",
  basicComponents,
);

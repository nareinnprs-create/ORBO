/**
 * G43 - the mobile render test harness.
 *
 * Mobile screens import `react-native` (View/Text/Button/TextInput/Pressable/ScrollView/...),
 * `expo-router` (Redirect/router), and the app's own `auth`/`api` singletons. None of those
 * render under bun test without a DOM or a native runtime, so this harness mocks them with thin
 * host components that render their children and props as data - enough to assert what a screen
 * draws and to press a button, with no native modules and no react-native-web dependency.
 *
 * Usage in a test file (see `settings-screen.test.tsx`):
 *
 *   import { installMobileMocks, renderScreen } from "./test-harness";
 *   installMobileMocks();
 *   ...
 *   const view = renderScreen(<SettingsScreen />);
 *   expect(view.text()).toContain("Preferences");
 *   view.press("Notifications");
 *
 * `installMobileMocks` calls `mock.module` for `react-native`, `expo-router`, `expo-secure-store`,
 * `expo-notifications`, and `../src/auth`, so the screen's imports resolve to the harness's
 * doubles. `react-test-renderer` (devDependency) renders the tree.
 */
import { mock } from "bun:test";
import { createElement, type ReactElement, type ReactNode } from "react";

type Rendered = {
  /** All text content in the tree, joined with newlines. */
  text: () => string;
  /** Find a node by its text (a button label or a Text child). */
  findText: (needle: string) => boolean;
  /** Press the first Pressable/Button whose text or title contains `label`. */
  press: (label: string) => void;
  /** Type into the first TextInput whose accessibilityLabel matches. */
  type: (label: string, value: string) => void;
  /** The react-test-renderer instance (for advanced assertions). */
  root: unknown;
  /** Unmount the tree. */
  unmount: () => void;
};

let renderer: typeof import("react-test-renderer") | undefined;

async function loadRenderer() {
  renderer ??= await import("react-test-renderer");
  return renderer;
}

/**
 * Install the module doubles. Call once at the top of a test file, before importing the screen.
 */
export function installMobileMocks() {
  const React = require("react") as typeof import("react");
  const host = (name: string) => {
    const Component = (props: Record<string, unknown>) =>
      React.createElement(name, props, props.children as ReactNode);
    Component.displayName = name;
    return Component;
  };
  const View = host("View");
  const Text = host("Text");
  const ScrollView = host("ScrollView");
  const TextInput = host("TextInput");
  const Pressable = host("Pressable");
  const Button = host("Button");
  const Switch = host("Switch");
  const Image = host("Image");
  const RefreshControl = host("RefreshControl");
  const SafeAreaView = host("SafeAreaView");
  const ActivityIndicator = host("ActivityIndicator");
  const Modal = host("Modal");
  const Platform = {
    OS: "ios",
    select: (value: Record<string, unknown>) => value.ios ?? value.default,
  };
  const StyleSheet = {
    create: (styles: unknown) => styles,
    flatten: (s: unknown) => s,
  };
  const Alert = { alert: () => {} };
  const AppState = {
    currentState: "active",
    addEventListener: () => ({ remove: () => {} }),
    removeEventListener: () => {},
  };

  mock.module("react-native", () => ({
    View,
    Text,
    ScrollView,
    TextInput,
    Pressable,
    Button,
    Switch,
    Image,
    RefreshControl,
    SafeAreaView,
    ActivityIndicator,
    Modal,
    Platform,
    StyleSheet,
    Alert,
    AppState,
    useColorScheme: () => "light",
    useWindowDimensions: () => ({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    }),
  }));

  const Redirect = (props: { href: string }) =>
    React.createElement("Redirect", props);
  const router = {
    push: () => {},
    replace: () => {},
    back: () => {},
  };
  mock.module("expo-router", () => ({
    Redirect,
    router,
    useRouter: () => router,
    useLocalSearchParams: () => ({}),
    Link: (props: { href: string; children?: ReactNode }) =>
      React.createElement("Link", props, props.children),
    Stack: { Screen: () => null },
  }));

  mock.module("expo-secure-store", () => ({
    getItemAsync: async () => null,
    setItemAsync: async () => {},
    deleteItemAsync: async () => {},
    getItem: () => null,
    setItem: () => {},
    deleteItem: () => {},
  }));

  mock.module("expo-notifications", () => ({
    setNotificationHandler: () => {},
    getLastNotificationResponse: async () => null,
    addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    getExpoPushTokenAsync: async () => ({ data: "ExponentPushToken[test]" }),
    setNotificationChannelAsync: async () => {},
    AndroidImportance: { DEFAULT: 3 },
  }));
}

/** Render a React element with react-test-renderer and return query helpers. */
export async function renderScreen(element: ReactElement): Promise<Rendered> {
  const { create, act } = await loadRenderer();
  let created: ReturnType<typeof create> | undefined;
  await act(async () => {
    created = create(element);
  });
  if (!created) throw new Error("react-test-renderer did not create a tree.");
  const instance = created;

  const collectText = (node: unknown): string[] => {
    if (node === null || node === undefined || typeof node === "boolean")
      return [];
    if (typeof node === "string" || typeof node === "number")
      return [String(node)];
    if (Array.isArray(node)) return node.flatMap(collectText);
    if (typeof node === "object") {
      const record = node as {
        props?: { children?: unknown };
        children?: unknown;
      };
      if (record.props && "children" in record.props) {
        return collectText(record.props.children);
      }
      if ("children" in record) return collectText(record.children);
    }
    return [];
  };

  const rendered: Rendered = {
    root: instance,
    text: () => collectText(instance.toJSON()).join("\n"),
    findText: (needle) => rendered.text().includes(needle),
    press: (label) => {
      let pressed = false;
      for (const type of ["Pressable", "Button"] as const) {
        for (const node of instance.root.findAllByType(type)) {
          const props = node.props as Record<string, unknown>;
          const labelText =
            typeof props.title === "string"
              ? props.title
              : collectText(node.children as unknown).join("");
          if (!labelText.includes(label)) continue;
          const onPress = props.onPress as (() => void) | undefined;
          if (typeof onPress === "function") {
            act(() => onPress());
            pressed = true;
            break;
          }
        }
        if (pressed) break;
      }
      if (!pressed)
        throw new Error(`No pressable with label "${label}" found.`);
    },
    type: (label, value) => {
      let typed = false;
      for (const node of instance.root.findAllByType("TextInput")) {
        const props = node.props as Record<string, unknown>;
        if (props.accessibilityLabel !== label) continue;
        const onChangeText = props.onChangeText as
          | ((value: string) => void)
          | undefined;
        if (typeof onChangeText === "function") {
          act(() => onChangeText(value));
          typed = true;
          break;
        }
      }
      if (!typed) throw new Error(`No TextInput with label "${label}" found.`);
    },
    unmount: () => {
      act(() => instance.unmount());
    },
  };
  return rendered;
}

/** Let pending effects/promises settle before asserting. */
export async function settle() {
  const { act } = await loadRenderer();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export { createElement };

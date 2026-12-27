import { Option, Schema } from "effect";

export const Inicio = Schema.TaggedStruct("inicio", {});

export const Movimientos = Schema.TaggedStruct("movimientos", {});

export const Registrar = Schema.TaggedStruct("registrar", {});

export const Presupuestos = Schema.TaggedStruct("presupuestos", {});

export const Asistente = Schema.TaggedStruct("asistente", {});

export const Ajustes = Schema.TaggedStruct("ajustes", {});

export const Correccion = Schema.TaggedStruct("correccion", {});

const TabRoute = Schema.Union([Inicio, Movimientos, Registrar, Presupuestos, Asistente]);

type TabRoute = typeof TabRoute.Type;

export const AppRoute = Schema.Union([...TabRoute.members, Ajustes, Correccion]);

export type AppRoute = typeof AppRoute.Type;

type TabEntry = Readonly<{
  name: TabRoute["_tag"];
  pathname: `/${string}`;
  label: string;
  hiddenLabel: boolean;
  symbol: Readonly<{ default: string; selected: string }>;
  material: string;
}>;

export const tabs = [
  {
    name: "inicio",
    pathname: "/",
    label: "Inicio",
    hiddenLabel: false,
    symbol: { default: "house", selected: "house.fill" },
    material: "home",
  },
  {
    name: "movimientos",
    pathname: "/movimientos",
    label: "Movimientos",
    hiddenLabel: false,
    symbol: { default: "list.bullet.rectangle", selected: "list.bullet.rectangle.fill" },
    material: "receipt_long",
  },
  {
    name: "registrar",
    pathname: "/registrar",
    label: "Registrar",
    hiddenLabel: true,
    symbol: { default: "plus.circle", selected: "plus.circle.fill" },
    material: "add_circle",
  },
  {
    name: "presupuestos",
    pathname: "/presupuestos",
    label: "Presupuestos",
    hiddenLabel: false,
    symbol: { default: "chart.pie", selected: "chart.pie.fill" },
    material: "pie_chart",
  },
  {
    name: "asistente",
    pathname: "/asistente",
    label: "Asistente",
    hiddenLabel: false,
    symbol: { default: "bubble.left", selected: "bubble.left.fill" },
    material: "chat_bubble",
  },
] as const satisfies readonly [TabEntry, TabEntry, TabEntry, TabEntry, TabEntry];

export type Tab = (typeof tabs)[number];

const TabName = Schema.Literals(tabs.map((tab) => tab.name));

type TabName = typeof TabName.Type;

const tabOf = (name: TabName): Tab => tabs.find((tab) => tab.name === name) ?? tabs[0];

export const routeHref = ({ _tag }: AppRoute): string =>
  _tag === "ajustes" || _tag === "correccion" ? `/${_tag}` : tabOf(_tag).pathname;

const tabRoutes: Readonly<Record<TabName, TabRoute>> = {
  inicio: Inicio.make({}),
  movimientos: Movimientos.make({}),
  registrar: Registrar.make({}),
  presupuestos: Presupuestos.make({}),
  asistente: Asistente.make({}),
};

export const RouteName = Schema.Literals([...TabName.literals, "ajustes"]);

export const routeNamed = (name: typeof RouteName.Type): AppRoute =>
  name === "ajustes" ? Ajustes.make({}) : tabRoutes[name];

export const routeAt = (pathname: string): Option.Option<AppRoute> =>
  Option.map(
    Option.fromUndefinedOr(tabs.find((tab) => tab.pathname === pathname)),
    (tab) => tabRoutes[tab.name]
  );

import { Context, Effect, Layer, Ref } from "effect";
import { type AppRoute, Inicio, isAboveTabs } from "./routes";

export type RouteFollower = (route: AppRoute) => Effect.Effect<void>;

export class Navigator extends Context.Service<
  Navigator,
  {
    readonly open: (route: AppRoute) => Effect.Effect<void>;
    readonly observe: (route: AppRoute) => Effect.Effect<void>;
    readonly current: Effect.Effect<AppRoute>;
    readonly tab: Effect.Effect<AppRoute>;
  }
>()("@fidy/mobile/navigation/navigator") {
  static readonly make = (follow: RouteFollower): Effect.Effect<Navigator["Service"]> =>
    Effect.gen(function* () {
      const location = yield* Ref.make<AppRoute>(Inicio.make({}));
      const tab = yield* Ref.make<AppRoute>(Inicio.make({}));

      const observe = (route: AppRoute): Effect.Effect<void> =>
        Effect.andThen(
          Ref.set(location, route),
          isAboveTabs(route) ? Effect.void : Ref.set(tab, route)
        );

      return Navigator.of({
        open: (route) =>
          follow(route).pipe(Effect.andThen(observe(route)), Effect.withSpan("Navigator.open")),
        observe: (route) => observe(route).pipe(Effect.withSpan("Navigator.observe")),
        current: Ref.get(location),
        tab: Ref.get(tab),
      });
    });

  static readonly layer = (follow: RouteFollower): Layer.Layer<Navigator> =>
    Layer.effect(this, this.make(follow));

  static readonly memory: Layer.Layer<Navigator> = this.layer(() => Effect.void);
}

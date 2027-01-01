import { DurableObject } from "cloudflare:workers";
import { Option } from "effect";
import { settledRowsOf } from "~/test-support/settled-rows.test-fixture";
import { Pricing as ProductionPricing } from "./subscription-runtime";

type PricingEnvironment = ConstructorParameters<typeof ProductionPricing>[1];

export class Pricing extends DurableObject<PricingEnvironment> {
  private readonly settledRows = settledRowsOf(this.ctx.storage);
  private readonly production = new ProductionPricing(this.ctx, this.env);

  override fetch(request: Request): Promise<Response> {
    return Option.getOrElse(this.settledRows.answer(request), () => this.production.fetch(request));
  }

  override alarm(): Promise<void> {
    return this.production.alarm();
  }
}

export class UserStore extends DurableObject {
  override fetch(request: Request): Promise<Response> {
    const { sql } = this.ctx.storage;

    return request.text().then((body) => {
      sql.exec("CREATE TABLE IF NOT EXISTS asked(url TEXT,body TEXT)");
      sql.exec("INSERT INTO asked VALUES(?,?)", request.url, body);

      return new Response(`{"request":${body},"outcome":"committed"}`, {
        headers: { "content-type": "application/json" },
      });
    });
  }
}

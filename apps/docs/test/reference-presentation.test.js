import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const reference = new URL("../dist/reference/", import.meta.url);

const read = (path = "") => readFileSync(new URL(path, reference), "utf8");

const operationPage = (id = "") => read(`${id.toLowerCase()}/index.html`);

const textOf = (html = "") => html.replace(/<[^>]+>/gu, "");

const captures = (text = "", pattern = /()/gu) =>
  Array.from(text.matchAll(pattern), ([, capture]) => capture);

const region = (html = "", heading = "") => {
  const [, ...regions] = html.split(`<section aria-labelledby="${heading}">`);

  assert.equal(regions.length, 1, `one ${heading} region`);

  return (regions[0] ?? "").split("</section>", 1)[0] ?? "";
};

const requiredRow = (name = "") =>
  `<td><code>${name}</code><span class="reference-required is-required">obligatorio</span></td>`;

const catalog = read("index.html");

const schemas = read("../referencia/esquemas/index.html");

const createTransaction = operationPage("transactions.createTransaction");

const batch = operationPage("operations.executeAtomicBatch");

const updateTransaction = operationPage("transactions.updateTransaction");

const operations = read("openapi.json")
  .split('\n        "operationId": "')
  .slice(1)
  .map((declaration) => ({
    operationId: declaration.slice(0, declaration.indexOf('"')),
    onlyDeclaresBody:
      declaration.includes('\n        "parameters": []') &&
      declaration.includes('\n        "requestBody": {'),
  }));

await test("marks the required properties of operation bodies and schemas", () => {
  assert.ok(region(createTransaction, "cuerpo-http").includes(requiredRow("occurredAt")));
  assert.ok(region(batch, "cuerpo-http").includes(requiredRow("calls")));
  assert.ok(schemas.includes(requiredRow("cap")));
});

await test("shows the body, the responses and the errors of an operation", () => {
  assert.match(region(createTransaction, "cuerpo-http"), /^<h2 [^>]*>Cuerpo HTTP<\/h2>/u);
  const responses = region(createTransaction, "respuestas-y-errores");
  assert.match(responses, /^<h2 [^>]*>Respuestas y errores<\/h2>/u);
  assert.ok(
    captures(responses, /<summary>(.*?)<\/summary>/gsu)
      .map(textOf)
      .includes("503Unavailable")
  );
});

await test("offers a filterable operation catalog grouped by domain", () => {
  const links = captures(catalog, /<li data-reference-item="[^"]*"><a href="([^"]*)"/gu);

  assert.match(catalog, /aria-label="Filtrar operaciones" placeholder="Filtrar 62 operaciones…"/u);
  assert.match(catalog, /<h2 id="dominio-budgets" [^>]*>budgets <span [^>]*>6<\/span><\/h2><ul>/u);
  assert.deepEqual(
    links,
    operations.map(({ operationId }) => `/reference/${operationId.toLowerCase()}`).sort()
  );
});

await test("lists every schema once under its own anchor with a search", () => {
  const anchors = captures(schemas, /<details class="schema-entry" id="([^"]*)"/gu);

  assert.match(schemas, /<input type="search" aria-label="Buscar por nombre de esquema"/u);
  assert.equal(new Set(anchors).size, 286);
  assert.equal(anchors.length, 286);
  assert.ok(anchors.includes("schema-ValidationFailedEncoded"));
  assert.ok(anchors.includes("schema-TransactionOccurredAt"));
  assert.equal(captures(schemas, /(<h3 [^>]*>JSON completo<\/h3>)/gu).length, 286);
});

await test("presents path parameters, union bodies and batch permissions", () => {
  assert.ok(textOf(updateTransaction).includes("id (path, obligatorio)"));
  assert.ok(region(updateTransaction, "cuerpo-http").includes(requiredRow("expectedRevision")));

  const union = textOf(region(operationPage("dashboard.applyDashboardEdit"), "cuerpo-http"));
  assert.ok(union.includes("Una de estas variantes del contrato:"));
  assert.ok(union.includes("la definición completa conserva todas sus condiciones."));
  assert.ok(batch.includes("<p>Se evalúan los permisos de cada operación del lote.</p>"));
});

await test("gives every operation one parameter region that says when it is empty", () => {
  const empty = "Esta operación no declara parámetros HTTP.";

  const regions = operations.map(({ operationId }) => {
    const parameters = region(operationPage(operationId), "parametros-http");
    assert.ok(parameters.startsWith('<h2 id="parametros-http">Parámetros HTTP</h2>'), operationId);

    return { operationId, onlyDeclaresBody: parameters.includes(empty) };
  });

  assert.equal(operations.length, 62);
  assert.deepEqual(regions, operations);
});

await test("lets the keyboard reach JSON blocks and hides the scrolling hint until it is needed", () => {
  const blocks = captures(createTransaction, /<pre class="astro-code([^>]*)>/gu);
  const hints = captures(createTransaction, /<div class="reference-json-footer"([^>]*)>/gu);

  assert.ok(blocks.length > 0);
  assert.ok(blocks.every((attributes) => attributes.includes('tabindex="0"')));
  assert.deepEqual(new Set(hints), new Set([" hidden"]));
  assert.equal(hints.length, blocks.length);
});

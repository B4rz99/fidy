import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const distribution = fileURLToPath(new URL("../dist/", import.meta.url));

const read = (path = "") => readFileSync(resolve(distribution, path), "utf8");

const files = new Set(
  readdirSync(distribution, { recursive: true, withFileTypes: true }).flatMap((entry) =>
    entry.isFile() ? [relative(distribution, resolve(entry.parentPath, entry.name))] : []
  )
);

const pages = [...files].flatMap((path) =>
  path.endsWith(".html") ? [{ path, html: read(path) }] : []
);

const textOf = (html = "") => html.replace(/<[^>]+>/gu, "");

const captures = (text = "", pattern = /()/gu) =>
  Array.from(text.matchAll(pattern), ([, capture]) => capture);

await test("opens in Spanish on the three customer journeys and offers the same guide as Markdown", () => {
  const home = read("index.html");
  const markdown = read("index.md");
  const journeys = ["Conectar mi agente", "Registrar y corregir", "Consultar mis finanzas"];
  const main = home.slice(home.indexOf("<main"), home.indexOf("</main>"));
  const headings = captures(main, /<h2\b[^>]*>(.*?)<\/h2>/gsu).map(textOf);

  assert.match(home, /^<!DOCTYPE html><html lang="es"/u);
  assert.match(home, /href="https:\/\/docs\.fidyapp\.com\/?"/u);
  assert.deepEqual(
    journeys.filter((journey) => !headings.includes(journey)),
    []
  );
  assert.match(markdown, /^# Guía de Fidy\n/u);
  assert.deepEqual(captures(markdown, /^## (.+)$/gmu), headings);
  assert.ok(read("llms.txt").includes("(https://docs.fidyapp.com/index.md)"));
});

await test("links every page to home, llms.txt and the reference, and never into the product", () => {
  const links = pages.map(({ path, html }) => ({
    path,
    home: /<a href="\/"><img src="\/fidy-logo\.png" alt="Fidy · Inicio"/u.test(html),
    agentIndex: /<a\b[^>]* href="\/llms\.txt"/u.test(html),
    reference: /<a\b[^>]* href="\/reference"/u.test(html),
    product:
      /href="(?:https:\/\/app\.fidyapp\.com)?\/(?:dashboard|transactions|budgets)[/?#"]/u.test(
        html
      ),
  }));

  assert.ok(pages.length > 0);
  assert.deepEqual(
    links,
    pages.map(({ path }) => ({
      path,
      home: true,
      agentIndex: true,
      reference: true,
      product: false,
    }))
  );
});

await test("resolves every local link to a published file or directory index", () => {
  const links = pages.flatMap(({ path, html }) =>
    captures(html, /\s(?:href|src)="(\/(?!\/)[^"]*)"/gu).map((target) => ({ path, target }))
  );

  const isPublished = (target = "") => {
    const path = decodeURIComponent(target.replace(/[?#].*$/u, "")).replace(/^\/|\/$/gu, "");

    return files.has(path) || files.has(path === "" ? "index.html" : `${path}/index.html`);
  };

  assert.ok(links.length > pages.length);
  assert.deepEqual(
    links.filter(({ target }) => !isPublished(target)),
    []
  );
});

await test("answers an unknown address with one Spanish heading", () => {
  assert.deepEqual(captures(read("404.html"), /<h1\b[^>]*>(.*?)<\/h1>/gsu).map(textOf), [
    "Esta página no está aquí.",
  ]);
});

await test("publishes the complete Gmail forwarding filter as HTML and Markdown", () => {
  const guide = [
    "from:(BBVA@bbvanet.com.co OR DAVIbankInforma@davibank.com OR noreply@rappicard.co)",
    "Reenviarlo a",
    "Gmail en un computador",
    "WhatsApp",
  ];

  for (const text of [textOf(read("correo/gmail/index.html")), read("correo/gmail.md")]) {
    assert.deepEqual(
      guide.filter((phrase) => !text.includes(phrase)),
      []
    );
  }
});

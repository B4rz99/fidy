import { expect, test } from "bun:test";
import { checkBaselineShrinks, compareComments, readBaseline } from "./check-comments";
import { commentsIn } from "./comment-syntax";

test.each([
  [
    "view.tsx",
    'const url = "https://x.co // no";\nconst slash = /\\/\\* no \\*\\//u; // sí\nconst view = <p title="/* no */">// no {/* child */}</p>; /* last\nline */',
    ["2 // sí", "3 /* child */", "3 /* last\nline */"],
  ],
  [
    "page.astro",
    '---\nconst title = "ñ // no"; // front\n---\n<!-- markup -->\n<p>{title /* expression */} // no</p>\n<script>\n  const url = "https://x.co"; // script\n</script>\n<style>\n  /* style */\n  p { content: "/* no */"; }\n</style>\n',
    ["2 // front", "4 <!-- markup -->", "5 /* expression */", "7 // script", "10 /* style */"],
  ],
  [
    "page.html",
    '<p title="<!-- no -->">ñ // no</p><!-- top -->\n<template><b></b><!-- inside --></template>\n<script>\n  "// no"; // script\n</script>\n<script type="application/json">{"url": "https://x.co", "a": "/* no */"}</script>\n<style>/* style */</style>\n',
    ["1 <!-- top -->", "2 <!-- inside -->", "4 // script", "7 /* style */"],
  ],
  [
    "theme.css",
    'a { content: "ñ /* no */"; background: url(https://x.co/*no*/); }\n/* yes */',
    ["2 /* yes */"],
  ],
  [
    "config.jsonc",
    '{\n  "url": "https://ñ.co /* no */", // line\n  /* block */ "a": 1\n}',
    ["2 // line", "3 /* block */"],
  ],
  [
    "ci.yml",
    "# top\nrun: |\n  # no\n  echo ñ # no\nfolded: >\n  # no\nquoted: \"a # no\"\nsingle: 'b # no'\nurl: https://x.co/#no\nplain: ñ # yes\n",
    ["1 # top", "10 # yes"],
  ],
  [
    "run.sh",
    "#!/usr/bin/env bash\n# top\necho \"ñ # no\" '# no' a#no # yes\ncat <<END\n# no\nEND\n# last\n",
    ["2 # top", "3 # yes", "7 # last"],
  ],
  [
    "tool.toml",
    'a = "ñ # no" # yes\nb = """\n# no\n"""\nc = \'# no\'\n# last\n',
    ["1 # yes", "6 # last"],
  ],
  [
    "schema.sql",
    "SELECT 'ñ '' -- no', \"a -- no\", `b /* no */`, [c -- no] -- yes\n/* block\n*/ FROM t;",
    ["1 -- yes", "2 /* block\n*/"],
  ],
])("finds only the real comments of %s, in source order", (file, source, expected) => {
  const comments = commentsIn({ file, source });
  expect(comments.map(({ line, text }) => `${line} ${text}`)).toEqual(expected);
  expect(comments.map(({ start, end }) => source.slice(start, end))).toEqual(
    comments.map(({ text }) => text)
  );
});

const hashOf = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("base64url");

test("allows each recorded comment once at its recorded path", () => {
  const kept = { file: "a.ts", line: 1, text: "// kept" };
  const secondCopy = { ...kept, line: 2 };
  const edited = { file: "a.ts", line: 3, text: "// edited" };
  const elsewhere = { ...kept, file: "b.ts" };

  const baseline = readBaseline(
    `"a.ts"\t${hashOf("// kept")}\t${hashOf("// original")}\n"gone.ts"\t${hashOf("// gone")}\n`
  );

  expect(compareComments({ comments: [kept, secondCopy, edited, elsewhere], baseline })).toEqual({
    added: [secondCopy, edited, elsewhere],
    retained: new Map([["a.ts", [hashOf("// kept")]]]),
    removed: 2,
  });
});

const previous = new Map([
  ["old.ts", ["one", "two"]],
  ["same.ts", ["three"]],
]);

const renames = [{ from: "old.ts", to: "new.ts" }];

test("lets the baseline shrink and follow a renamed file", () => {
  expect(() => {
    checkBaselineShrinks({ baseline: new Map([["new.ts", ["two", "one"]]]), previous, renames });
  }).not.toThrow();
});

test.each([
  ["new.ts", ["one", "two", "extra"]],
  ["new.ts", ["one", "one"]],
  ["old.ts", ["one"]],
  ["unrelated.ts", ["three"]],
])("refuses a baseline that grows in %s to %p", (file, hashes) => {
  expect(() => {
    checkBaselineShrinks({ baseline: new Map([[file, hashes]]), previous, renames });
  }).toThrow(new Error(`${file}: comment baseline can only shrink.`));
});

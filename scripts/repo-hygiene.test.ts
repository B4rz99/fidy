import { expect, test } from "bun:test";
import lock from "../skills-lock.json";

const root = new URL("../", import.meta.url).pathname;

const filesIn = (directory: string, pattern: string): ReadonlyArray<string> =>
  Array.from(new Bun.Glob(pattern).scanSync({ cwd: root + directory, dot: true })).sort(
    (left, right) => left.localeCompare(right)
  );

const filesMatching = (
  directory: string,
  files: ReadonlyArray<string>,
  pattern: RegExp
): Promise<ReadonlyArray<string>> =>
  Promise.all(
    files.map((path) =>
      Bun.file(`${root}${directory}/${path}`)
        .text()
        .then((text) => (pattern.test(text) ? [path] : []))
    )
  ).then((matches) => matches.flat());

test("workflows install Bun only through the repository's own action", () => {
  const workflows = filesIn(".github/workflows", "*.{yml,yaml}");
  expect(workflows).not.toBeEmpty();

  return filesMatching(".github/workflows", workflows, /oven-sh\/setup-bun|bun-version:/u).then(
    (matches) => {
      expect(matches).toEqual([]);
    }
  );
});

const skills = ".agents/skills";

test.each(Object.entries(lock.skills))(
  "the installed skill %s matches its recorded hash",
  (name, { computedHash }) => {
    const directory = `${skills}/${name}`;
    const files = filesIn(directory, "**/*");

    return Promise.all(files.map((path) => Bun.file(`${root}${directory}/${path}`).bytes())).then(
      (contents) => {
        const hasher = new Bun.CryptoHasher("sha256");
        contents.forEach((content, index) => {
          hasher.update(`${files[index]}\0`).update(content).update("\0");
        });
        expect(hasher.digest("hex")).toBe(computedHash);
      }
    );
  }
);

test("the shadcn skill names its upstream commit and never the latest release", () => {
  const directory = `${skills}/shadcn`;
  const files = filesIn(directory, "**/*").filter((path) => path !== "SOURCE.md");

  return Promise.all([
    filesMatching(directory, files, /shadcn@latest/u),
    filesMatching(directory, ["SOURCE.md"], /a85299a9/u),
  ]).then((matches) => {
    expect(matches).toEqual([[], ["SOURCE.md"]]);
  });
});

test.each(["deploy-app.yml", "deploy-site.yml", "docs-publication.yml"])(
  "%s deploys from pushes to trunk and cannot be started by hand",
  (workflow) =>
    Bun.file(`${root}.github/workflows/${workflow}`)
      .text()
      .then((text) => {
        const workflowFile = Bun.YAML.parse(text);
        expect(workflowFile).toHaveProperty("on.push.branches", ["trunk"]);
        expect(workflowFile).not.toHaveProperty("on.workflow_dispatch");
      })
);

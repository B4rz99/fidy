import { expect, it } from "vitest";
import { decodeBuildMetafile } from "../../scripts/build-metafile";

const metafile = { inputs: { "src/client.ts": { bytes: 12 } } };

it("decodes a metafile and its JSON text to the inputs", () => {
  expect(decodeBuildMetafile(metafile)).toEqual(metafile);
  expect(decodeBuildMetafile(JSON.stringify(metafile))).toEqual(metafile);
});

it.each([null, [], { inputs: null }, { inputs: [] }, '{"inputs":', '{"inputs":[]}'])(
  "refuses %j as a metafile",
  (value) => {
    expect(() => decodeBuildMetafile(value)).toThrow(/metafile/u);
  }
);

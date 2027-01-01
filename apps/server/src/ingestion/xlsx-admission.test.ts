import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { deflateRawSync } from "node:zlib";
import type { ParsedStatement, StatementParseFailed } from "./declarations";
import { statementParserLimits } from "./declarations";
import { parseStatementFile } from "./operations";

type Member = Readonly<{
  name: string;
  data: Uint8Array;
  method: number;
  expandedSize: number;
  compressedSize: number;
  localShift: number;
}>;

type Members = ReadonlyArray<readonly [part: string, text: string]>;

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const header = (
  bytes: number,
  fields: ReadonlyArray<readonly [offset: number, value: number, width: 2 | 4]>
): Uint8Array => {
  const view = new DataView(new ArrayBuffer(bytes));

  for (const [offset, value, width] of fields) {
    if (width === 2) view.setUint16(offset, value, true);
    else view.setUint32(offset, value, true);
  }

  return new Uint8Array(view.buffer);
};

const stored = (name: string, data: Uint8Array): Member => ({
  name,
  data,
  method: 0,
  expandedSize: data.length,
  compressedSize: data.length,
  localShift: 0,
});

const zip = (members: ReadonlyArray<Member>): Uint8Array => {
  const files: Array<Uint8Array> = [];
  const directory: Array<Uint8Array> = [];
  let offset = 0;

  for (const { name, data, method, expandedSize, compressedSize, localShift } of members) {
    const title = utf8(name);
    files.push(
      header(30, [
        [0, 0x04034b50, 4],
        [8, method, 2],
        [26, title.length, 2],
      ]),
      title,
      data
    );
    directory.push(
      header(46, [
        [0, 0x02014b50, 4],
        [10, method, 2],
        [20, compressedSize, 4],
        [24, expandedSize, 4],
        [28, title.length, 2],
        [42, offset + localShift, 4],
      ]),
      title
    );
    offset += 30 + title.length + data.length;
  }

  const end = header(22, [
    [0, 0x06054b50, 4],
    [8, members.length, 2],
    [10, members.length, 2],
    [12, directory.reduce((total, { length }) => total + length, 0), 4],
    [16, offset, 4],
  ]);

  return new Uint8Array(Bun.concatArrayBuffers([...files, ...directory, end]));
};

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml";

const [types, book, links, sheet, strings, styles, metadata] = [
  "[Content_Types].xml",
  "xl/workbook.xml",
  "xl/_rels/workbook.xml.rels",
  "xl/worksheets/sheet1.xml",
  "xl/sharedStrings.xml",
  "xl/styles.xml",
  "xl/metadata.xml",
] as const;

const override = (part: string, type: string): string =>
  `<Override PartName="/${part}" ContentType="${type}"/>`;

const relationship = (id: string, type: string, target: string): string =>
  `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"/>`;

const base = new Map<string, string>([
  [
    types,
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${[
      [book, "sheet.main"],
      [sheet, "worksheet"],
      [strings, "sharedStrings"],
      [styles, "styles"],
      [metadata, "sheetMetadata"],
    ]
      .map(([part = "", type = ""]) => override(part, `${contentType}.${type}+xml`))
      .join("")}</Types>`,
  ],
  [
    book,
    `<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="Uno" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  ],
  [
    links,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${[
      relationship("rId1", "worksheet", "worksheets/sheet1.xml"),
      relationship("rId2", "sharedStrings", "sharedStrings.xml"),
      relationship("rId3", "styles", "styles.xml"),
      relationship("rId4", "sheetMetadata", "metadata.xml"),
    ].join("")}</Relationships>`,
  ],
  [
    sheet,
    `<worksheet xmlns="${main}"><dimension ref="A1:B2"/><cols><col min="1" max="2"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Valor</t></is></c></row><row r="2"><c r="A2" s="1"><v>5</v></c><c r="B2"><f t="normal">1+1</f><v>2</v></c></row></sheetData><hyperlinks><hyperlink ref="A1"/></hyperlinks></worksheet>`,
  ],
  [strings, `<sst xmlns="${main}"><si><t>Fecha</t></si></sst>`],
  [
    styles,
    `<styleSheet xmlns="${main}"><numFmts><numFmt numFmtId="164" formatCode="0.00"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
  ],
  [
    metadata,
    `<metadata xmlns="${main}"><metadataTypes><metadataType name="A"/></metadataTypes><futureMetadata name="A"/></metadata>`,
  ],
]);

const listed = (members: Iterable<readonly [string, string]>): ReadonlyArray<Member> =>
  Array.from(members, ([name, text]) => stored(name, utf8(text)));

const archive = (changes: Members = []): Uint8Array => zip(listed(new Map([...base, ...changes])));

const part = (name: string, text: string): Members => [[name, text]];

const swap = (part: string, found: string, replacement: string): Members => {
  const text = base.get(part) ?? "";
  expect(text).toContain(found);

  return [[part, text.replace(found, () => replacement)]];
};

const append = (part: string, xml: string): Members => swap(part, "</", `${xml}</`);

const atEnd = (part: string, xml: string): Members => {
  const [root = ""] = /<\/[A-Za-z]+>$/u.exec(base.get(part) ?? "") ?? [];

  return swap(part, root, `${xml}${root}`);
};

const sheetOf = (rows: string, before = ""): Members => [
  [sheet, `<worksheet xmlns="${main}">${before}<sheetData>${rows}</sheetData></worksheet>`],
];

const columnName = (index: number): string =>
  index < 26
    ? String.fromCharCode(65 + index)
    : `${columnName(Math.floor(index / 26) - 1)}${columnName(index % 26)}`;

const row = (cells: number, cell: string): string =>
  `<row r="1">${Array.from({ length: cells }, (_, index) => `<c r="${columnName(index)}1"${cell}</c>`).join("")}</row>`;

const refusal = (bytes: Uint8Array): Effect.Effect<string, ParsedStatement> =>
  parseStatementFile(bytes).pipe(
    Effect.flip,
    Effect.map(({ safeReason }) => safeReason)
  );

const firstRow = (bytes: Uint8Array): Effect.Effect<ReadonlyArray<string>, StatementParseFailed> =>
  parseStatementFile(bytes).pipe(Effect.map(({ sheets }) => sheets[0].rows[0].fields));

type Case = Readonly<{ name: string; changes: Members }>;

const refusesEach = (reason: string, cases: ReadonlyArray<Case>): void => {
  it.effect.each(cases)(`refuses $name as ${reason}`, ({ changes }) =>
    Effect.gen(function* () {
      expect(yield* refusal(archive(changes))).toBe(reason);
    })
  );
};

const acceptsEach = (cases: ReadonlyArray<Case>): void => {
  it.effect.each(cases)("accepts $name", ({ changes }) =>
    Effect.gen(function* () {
      expect(yield* firstRow(archive(changes))).toStrictEqual(["Fecha", "Valor"]);
    })
  );
};

const metadataOf = (kinds: number, future: number): Members => [
  [
    metadata,
    `<metadata xmlns="${main}"><metadataTypes>${'<metadataType name="A"/>'.repeat(kinds)}</metadataTypes>${'<futureMetadata name="A"/>'.repeat(future)}</metadata>`,
  ],
];

const manySheets = (count: number): Members => {
  const extra = Array.from({ length: count - 1 }, (_, index) => index + 2);
  const join = (write: (number: number) => string): string => extra.map(write).join("");
  const worksheet = `${contentType}.worksheet+xml`;

  return [
    ...extra.map((number) => [`xl/worksheets/sheet${number}.xml`, base.get(sheet) ?? ""] as const),
    ...append(
      types,
      join((number) => override(`xl/worksheets/sheet${number}.xml`, worksheet))
    ),
    ...append(
      links,
      join((number) => relationship(`s${number}`, "worksheet", `worksheets/sheet${number}.xml`))
    ),
    ...append(
      book,
      join((number) => `<sheet name="S${number}" sheetId="${number}" r:id="s${number}"/>`)
    ),
  ];
};

const columns = (attributes: string): Members =>
  swap(sheet, '<col min="1" max="2"/>', `<col ${attributes}/>`);

const hyperlink = (reference: string): Members =>
  swap(sheet, '<hyperlink ref="A1"/>', `<hyperlink ref="${reference}"/>`);

const format = (id: string, code: string): Members =>
  swap(styles, 'numFmtId="164" formatCode="0.00"', `numFmtId="${id}" formatCode="${code}"`);

const richText =
  '<r><t>Fe</t></r><r><t>cha</t></r><rPh sb="0" eb="1"><t>x</t></rPh><phoneticPr fontId="1"/>';

acceptsEach([
  { name: "the workbook that every refused one changes", changes: [] },
  {
    name: "runs and phonetics in a shared string",
    changes: swap(strings, "<t>Fecha</t>", richText),
  },
  { name: "32 metadata types and 32 future records", changes: metadataOf(32, 32) },
  { name: "a number format of 256 bytes", changes: format("164", "é".repeat(128)) },
  { name: "the number format id 392", changes: format("392", "0.00") },
  { name: "a column range that reaches column 200", changes: columns('min="1" max="200"') },
  { name: "a hyperlink on the last cell of the limits", changes: hyperlink("GR20001") },
  { name: "20 sheets", changes: manySheets(20) },
  { name: "a dimension of 20,000 data rows", changes: swap(sheet, "A1:B2", "A1:B20001") },
]);

refusesEach("resource-limit", [
  { name: "an IWA document", changes: part("INDEX/DOCUMENT.IWA", "x") },
  ...["comments", "threadedcomments", "externalLink"].map((type) => ({
    name: `the content type ${type}`,
    changes: append(types, override("xl/other.xml", `${contentType}.${type}+xml`)),
  })),
  ...["comments", "threadedComment", "externalLink"].map((type) => ({
    name: `the relationship ${type}`,
    changes: append(links, relationship("rId9", type, "other.xml")),
  })),
  ...["comments", "ThreadedComments", "externalLink"].map((root) => ({
    name: `a part whose root is ${root}`,
    changes: part("xl/other.xml", `<${root}/>`),
  })),
  {
    name: "a binary workbook beside an unrelated XML member",
    changes: [...part("xl/workbook.bin", "x"), ...part("docProps/other.xml", "<other/>")],
  },
  {
    name: "the content type of a binary workbook",
    changes: append(
      types,
      override("xl/other", "application/vnd.ms-excel.sheet.binary.macroEnabled.main")
    ),
  },
  {
    name: "a relationship to a binary worksheet",
    changes: append(links, relationship("rId9", "worksheet", "worksheets/sheet9.bin")),
  },
  {
    name: "a worksheet declared as XML under a binary name",
    changes: append(types, override("xl/sheet9.bin", `${contentType}.worksheet+xml`)),
  },
  { name: "33 metadata types", changes: metadataOf(33, 1) },
  { name: "33 future metadata records", changes: metadataOf(1, 33) },
  { name: "1,000 metadata types and future records", changes: metadataOf(1_000, 1_000) },
  { name: "a number format of 257 bytes", changes: format("164", `${"é".repeat(128)}0`) },
  { name: "the number format id 393", changes: format("393", "0.00") },
  ...["shared", "array"].flatMap((kind) => [
    { name: `a formula that is ${kind}`, changes: swap(sheet, 't="normal"', `t="${kind}"`) },
    {
      name: `a formula that hides being ${kind} inside another attribute`,
      changes: swap(sheet, 't="normal"', `t="normal" note='t="${kind}"'`),
    },
  ]),
  { name: "a column range that reaches column 201", changes: columns('min="1" max="201"') },
  { name: "a column range without end", changes: columns('min="1" max="1000000000"') },
  {
    name: "501 ranges of 200 columns",
    changes: swap(sheet, '<col min="1" max="2"/>', '<col min="1" max="200"/>'.repeat(501)),
  },
  {
    name: "200 columns with 50,000 bytes of attributes",
    changes: columns(`min="1" max="200" note="${"x".repeat(50_000)}"`),
  },
  { name: "a hyperlink beyond column 200", changes: hyperlink("A1:GS1") },
  { name: "a hyperlink beyond row 20,001", changes: hyperlink("A1:A20002") },
  {
    name: "two hyperlinks over 100,000 cells each",
    changes: swap(sheet, '<hyperlink ref="A1"/>', '<hyperlink ref="A1:GR500"/>'.repeat(2)),
  },
  { name: "21 sheets", changes: manySheets(21) },
  { name: "a dimension beyond 20,000 data rows", changes: swap(sheet, "A1:B2", "A1:B20002") },
  { name: "a dimension of 100,001 cells", changes: swap(sheet, "A1:B2", "A1:K9091") },
  {
    name: "dimensions beyond 100,000 cells in two sheets together",
    changes: [...manySheets(2), ...swap(sheet, "A1:B2", "A1:GR500")],
  },
  {
    name: "a long text under a number format that repeats it",
    changes: [
      ...format("164", "@".repeat(256)),
      ...swap(sheet, 't="inlineStr"><is><t>', `s="1" t="inlineStr"><is><t>${"x".repeat(40_000)}`),
    ],
  },
]);

const aliased = [
  { part: sheet, attribute: "t", written: 't="s"' },
  { part: sheet, attribute: "s", written: 's="1"' },
  { part: sheet, attribute: "t", written: 't="normal"' },
  { part: styles, attribute: "numFmtId", written: 'numFmtId="164"' },
  { part: styles, attribute: "formatCode", written: 'formatCode="0.00"' },
  { part: sheet, attribute: "max", written: 'max="2"' },
  { part: sheet, attribute: "ref", written: 'ref="A1"' },
];

refusesEach("malformed-file", [
  { name: "a worksheet part with another root", changes: part(sheet, `<other xmlns="${main}"/>`) },
  { name: "a shared string with attributes", changes: swap(strings, "<si>", '<si count="1">') },
  { name: "a cell type in a foreign namespace", changes: swap(sheet, 't="s"', 'bad:t="s"') },
  ...aliased.flatMap(({ part, attribute, written }) =>
    [attribute.toUpperCase(), `${attribute}_x`].map((alias) => ({
      name: `the attribute ${alias} beside ${written}`,
      changes: swap(part, written, `${written} ${alias}="1"`),
    }))
  ),
  { name: "markup in a shared string text", changes: swap(strings, "Fecha", "Fe<b/>cha") },
  { name: "markup in an inline string text", changes: swap(sheet, "Valor", "Va<b/>lor") },
  { name: "markup in a cell value", changes: swap(sheet, "<v>5</v>", "<v>5<b/></v>") },
  { name: "markup in a formula", changes: swap(sheet, "1+1", "1+1<b/>") },
  { name: "a table in a shared string", changes: swap(strings, "</si>", "<table/></si>") },
  { name: "a table in an inline string", changes: swap(sheet, "</is>", "<table/></is>") },
  {
    name: "two sheets that share a relationship",
    changes: append(book, '<sheet name="Dos" sheetId="2" r:id="rId1"/>'),
  },
  {
    name: "two sheets that reach one worksheet through different targets",
    changes: [
      ...append(book, '<sheet name="Dos" sheetId="2" r:id="rId9"/>'),
      ...append(links, relationship("rId9", "worksheet", "/xl/worksheets/sheet1.xml")),
    ],
  },
  ...[types, book, sheet, strings, styles].flatMap((part) =>
    ["<!--x-->", "<?x y?>", "<![CDATA[ ]]>"].map((markup) => ({
      name: `${markup} in ${part}`,
      changes: atEnd(part, markup),
    }))
  ),
  {
    name: "a second section of cell formats",
    changes: atEnd(styles, '<cellXfs><xf numFmtId="0"/></cellXfs>'),
  },
]);

it.effect("refuses an archive without content types even when it holds another workbook", () =>
  Effect.gen(function* () {
    const members = listed(base).filter(({ name }) => name !== types);
    const nested = stored("Index.zip", archive());

    expect(yield* refusal(zip(members))).toBe("malformed-file");
    expect(yield* refusal(zip([...members, nested]))).toBe("malformed-file");
  })
);

const note = stored("note.txt", utf8("notes"));

const bytesFromNote = [...listed(base), note].reduce(
  (total, { name }) => total + 46 + name.length,
  note.data.length + 22
);

it.effect.each([
  { name: "a larger expanded size", forged: { expandedSize: 6 } },
  { name: "a smaller expanded size", forged: { expandedSize: 4 } },
  { name: "an unsupported compression method", forged: { method: 12 } },
  {
    name: "a compressed size beyond the file and the expanded size that is left in it",
    forged: { compressedSize: 1_000_000, expandedSize: bytesFromNote },
  },
  { name: "a local header beyond the file", forged: { localShift: 1_000_000 } },
])("refuses a ZIP member that states $name", ({ forged }) =>
  Effect.gen(function* () {
    expect(yield* firstRow(zip([...listed(base), note]))).toStrictEqual(["Fecha", "Valor"]);
    expect(yield* refusal(zip([...listed(base), { ...note, ...forged }]))).toBe("malformed-file");
  })
);

const expandedTo = (total: number): Uint8Array => {
  const members = [...listed(base), stored("stored", new Uint8Array(5_000_000))];
  const rest = total - members.reduce((sum, { data }) => sum + data.length, 0);
  const data = new Uint8Array(deflateRawSync(new Uint8Array(rest)));

  return zip([...members, { ...stored("deflated", data), method: 8, expandedSize: rest }]);
};

it.effect("accepts exactly 12 MiB of expanded bytes and refuses one more", () =>
  Effect.gen(function* () {
    const { maximumExpandedBytes } = statementParserLimits;

    expect(yield* firstRow(expandedTo(maximumExpandedBytes))).toStrictEqual(["Fecha", "Valor"]);
    expect(yield* refusal(expandedTo(maximumExpandedBytes + 1))).toBe("resource-limit");
  })
);

it.effect("accepts 100,000 cells with their column work and refuses one more", () =>
  Effect.gen(function* () {
    const before = `<dimension ref="A1:GR500"/><cols>${'<col min="1" max="200"/>'.repeat(499)}</cols>`;
    const full = row(200, "><v>1</v>");
    const extra = '<row r="500"><c r="A500"/></row>';

    expect(yield* firstRow(archive(sheetOf(full, before)))).toHaveLength(200);
    expect(yield* refusal(archive(sheetOf(`${full}${extra}`, before)))).toBe("resource-limit");
  })
);

it.effect("accepts 8 MiB of stored and referenced text and refuses one byte more", () =>
  Effect.gen(function* () {
    const text = "x".repeat(65_535);
    const shared = swap(strings, "Fecha", text);
    const cells = row(128, ' t="s"><v>0</v>');
    const longer = cells.replace("<v>0</v>", "<v>00</v>");

    expect(yield* firstRow(archive([...shared, ...sheetOf(cells)]))).toHaveLength(128);
    expect(yield* refusal(archive([...shared, ...sheetOf(longer)]))).toBe("resource-limit");
  })
);

it.effect.each([
  { name: "a shared string", part: strings, found: "Fecha", digit: "1", letters: "" },
  { name: "an inline string", part: sheet, found: "Valor", digit: "1", letters: "" },
  { name: "escaped digits", part: sheet, found: "Valor", digit: "_x0031_", letters: "" },
  { name: "digits before letters", part: strings, found: "Fecha", digit: "1", letters: "abc" },
])("accepts 128 digits in $name and refuses 129", ({ part, found, digit, letters }) =>
  Effect.gen(function* () {
    const written = (digits: number): Uint8Array =>
      archive(swap(part, found, `${digit.repeat(digits)}${letters}`));

    expect(yield* firstRow(written(128))).toContain(`${"1".repeat(128)}${letters}`);
    expect(yield* refusal(written(129))).toBe("resource-limit");
  })
);

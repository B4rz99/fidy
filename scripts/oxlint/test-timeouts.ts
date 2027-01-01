import type { CallExpression, Node, Rule, RuleContext, Visitors } from "./ast-types.d.ts";
import { bindingOf, importPath, staticName } from "./test-guards.js";

const testModules = new Set(["vitest", "@effect/vitest", "bun:test", "node:test"]);

const testFunctions = new Set([
  "it",
  "test",
  "describe",
  "layer",
  "beforeAll",
  "beforeEach",
  "afterAll",
  "afterEach",
]);

const suites = new Set(["describe", "layer"]);

const rootOf = (node: Node): Node => {
  if (node.type === "MemberExpression") return rootOf(node.object);

  return node.type === "CallExpression" ? rootOf(node.callee) : node;
};

const definitionsOf = (
  context: RuleContext,
  callee: Node
): NonNullable<ReturnType<typeof bindingOf>>["defs"] => {
  const root = rootOf(callee);

  return root.type === "Identifier" ? (bindingOf(context, root)?.defs ?? []) : [];
};

const importedName = (node: Node): string => {
  const [source = "", name = ""] = importPath(node);

  return testModules.has(source) ? name : "";
};

const opensSuite = (context: RuleContext, callee: Node): boolean => {
  if (callee.type === "CallExpression") return opensSuite(context, callee.callee);

  if (callee.type === "MemberExpression") {
    return staticName(callee.property) === "layer" && isTestFunction(context, callee);
  }

  const [definition] = definitionsOf(context, callee);

  return definition?.type === "ImportBinding" && suites.has(importedName(definition.node));
};

const isTestFunction = (context: RuleContext, callee: Node): boolean => {
  const [definition] = definitionsOf(context, callee);

  if (definition?.type === "Parameter") {
    const { parent } = definition.node;

    return (
      definition.name.parent === definition.node &&
      parent?.type === "CallExpression" &&
      opensSuite(context, parent.callee)
    );
  }

  return definition?.type === "ImportBinding" && testFunctions.has(importedName(definition.node));
};

const isTimeout = (node: CallExpression["arguments"][number]): boolean => {
  if (node.type === "Literal") return /^[0-9]/u.test(node.raw ?? "");

  return (
    node.type === "ObjectExpression" &&
    node.properties.some(
      (property) => property.type === "Property" && staticName(property.key) === "timeout"
    )
  );
};

const noCustomTimeouts = {
  meta: {
    type: "problem",
    docs: { description: "Keep every test within its suite's deadline" },
    messages: {
      customTimeout:
        "Custom test timeouts are banned. Find what the test waits for: share its slow setup, drive its timers with TestClock or advanceTimers, or test the decision without the platform.",
    },
    schema: [],
  },
  create(context: RuleContext): Visitors {
    return {
      CallExpression(node: CallExpression): void {
        if (!isTestFunction(context, node.callee)) return;
        const timeout = node.arguments.slice(1).find(isTimeout);

        if (timeout !== undefined) context.report({ node: timeout, messageId: "customTimeout" });
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "test-timeouts" },
  rules: { "no-custom-timeouts": noCustomTimeouts },
};

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { proto } = require("@hashgraph/proto");
const ts = require("typescript");

const testsDir = join(__dirname, "../../src/tests");

// The status in assert.equal(err.data.status, "X") or
// expect(err.data.status).to.equal("X").
function expectedStatus(node, source) {
  if (!ts.isCallExpression(node)) {
    return undefined;
  }
  const callee = node.expression.getText(source).replace(/\s/g, "");
  const literal =
    callee === "assert.equal" &&
    node.arguments[0].getText(source).endsWith(".data.status")
      ? node.arguments[1]
      : /^expect\(\w+\.data\.status\)\.to\.equal$/.test(callee)
        ? node.arguments[0]
        : undefined;
  return literal && ts.isStringLiteral(literal) ? literal.text : undefined;
}

test("tests only expect response codes that exist in the protobufs", () => {
  let checked = 0;
  const unknown = [];

  for (const file of readdirSync(testsDir, { recursive: true })) {
    if (!file.endsWith(".ts")) {
      continue;
    }
    const source = ts.createSourceFile(
      file,
      readFileSync(join(testsDir, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    (function visit(node) {
      const status = expectedStatus(node, source);
      if (status !== undefined) {
        checked++;
        if (!(status in proto.ResponseCodeEnum)) {
          const { line } = source.getLineAndCharacterOfPosition(
            node.getStart(source),
          );
          unknown.push(`${file}:${line + 1} ${status}`);
        }
      }
      ts.forEachChild(node, visit);
    })(source);
  }

  assert.ok(checked > 0, "No expected response codes found");
  assert.deepEqual(unknown, []);
});

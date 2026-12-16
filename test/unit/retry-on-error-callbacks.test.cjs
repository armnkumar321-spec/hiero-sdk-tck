const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");
const { retryOnError } = require("../../src/utils/helpers/retry-on-error");

const srcDir = join(__dirname, "../../src");
const sources = readdirSync(srcDir, { recursive: true })
  .filter((file) => file.endsWith(".ts"))
  .map((file) =>
    ts.createSourceFile(
      file,
      readFileSync(join(srcDir, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    ),
  );

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const isAsync = (node) =>
  node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword);

// Sync verifiers throw, async ones reject, so the stubs have to do the same.
const asyncVerifiers = new Set();
for (const source of sources) {
  walk(source, (node) => {
    const fn = ts.isVariableDeclaration(node) ? node.initializer : node;
    if (fn && ts.isFunctionLike(fn) && isAsync(fn) && node.name) {
      asyncVerifiers.add(node.name.getText(source));
    }
  });
}

// The verifier call made by a statement, with or without await/return.
function verifierCall(node) {
  let call = node;
  while (
    call &&
    (ts.isExpressionStatement(call) ||
      ts.isReturnStatement(call) ||
      ts.isAwaitExpression(call))
  ) {
    call = call.expression;
  }
  return call &&
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text.startsWith("verify")
    ? call.expression.text
    : undefined;
}

// Every retryOnError callback that does nothing but call verifiers.
const callbacks = [];
for (const source of sources) {
  walk(source, (node) => {
    if (
      !ts.isCallExpression(node) ||
      node.expression.getText(source) !== "retryOnError" ||
      !ts.isFunctionLike(node.arguments[0])
    ) {
      return;
    }
    const [callback] = node.arguments;
    const verifiers = (
      ts.isBlock(callback.body) ? callback.body.statements : [callback.body]
    ).map(verifierCall);
    if (verifiers.length > 0 && verifiers.every(Boolean)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      callbacks.push({
        location: `${source.fileName}:${line + 1}`,
        code: `(${callback.getText(source)})`,
        verifiers,
      });
    }
  });
}

// Builds the callback with its nth verifier call failing and the rest passing.
// Any other identifier it uses, such as a token ID, resolves to a placeholder.
function buildCallback({ code }, failingCall) {
  let calls = 0;
  const scope = new Proxy(
    {},
    {
      has: () => true,
      get: (_, name) => {
        if (name === Symbol.unscopables) {
          return undefined;
        }
        if (!String(name).startsWith("verify")) {
          return {};
        }
        return () => {
          const error =
            calls++ === failingCall ? new Error("verifier failed") : undefined;
          if (asyncVerifiers.has(name)) {
            return error ? Promise.reject(error) : Promise.resolve();
          }
          if (error) {
            throw error;
          }
        };
      },
    },
  );
  return new Function("scope", `with (scope) { return ${code}; }`)(scope);
}

test("a failing verifier fails the retryOnError callback that calls it", async () => {
  assert.ok(callbacks.length > 0, "No verifier callbacks found");

  // A discarded promise surfaces here instead of crashing the test runner.
  const ignoreRejection = () => {};
  process.on("unhandledRejection", ignoreRejection);

  const swallowed = [];
  for (const callback of callbacks) {
    for (const [index, verifier] of callback.verifiers.entries()) {
      try {
        await retryOnError(buildCallback(callback, index), 1);
        swallowed.push(`${callback.location} ${verifier}`);
      } catch (error) {
        assert.equal(error.message, "verifier failed", callback.location);
      }
    }
  }

  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", ignoreRejection);
  assert.deepEqual(swallowed, []);
});

// Structural gates for docs/orchestrator/spec.md. Use syntax nodes, never patterns in comments or strings.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const files = new Map(readdirSync(root, { recursive: true }).filter(name => name.endsWith(".ts")).map(name => {
  const path = resolve(root, name);
  return [path, ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest)];
}));

test("static imports and re-exports stay acyclic even when type-only edges are included", t => {
  const seen = new Set();
  const chain = [];
  let edges = 0;
  function visit(path) {
    if (seen.has(path)) return;
    const source = files.get(path);
    assert.ok(source, "Unresolved internal dependency " + path);
    if (chain.includes(path)) {
      assert.fail("Dependency cycle " + [...chain.slice(chain.indexOf(path)), path].map(p => relative(root, p)).join(" → "));
    }
    chain.push(path);
    const imports = new Set();
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      const specifier = node.moduleSpecifier?.text;
      if (specifier?.startsWith(".")) imports.add(resolve(dirname(path), specifier));
    }
    edges += imports.size;
    for (const dep of imports) visit(dep);
    chain.pop();
    seen.add(path);
  }
  for (const file of files.keys()) visit(file);
  t.diagnostic(seen.size + " modules, " + edges + " static edges including types");
});

function measure(file, name) {
  const source = files.get(resolve(root, file));
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.body && node.name?.text === name);
  assert.ok(fn?.body, "Missing function " + name);
  const line = position => source.getLineAndCharacterOfPosition(position).line;
  let branches = 0;
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isIfStatement(node) || ts.isIterationStatement(node, false) || ts.isConditionalExpression(node) ||
        ts.isCaseClause(node) || ts.isCatchClause(node)) branches++;
    ts.forEachChild(node, visit);
  }
  visit(fn.body);
  return { lines: line(fn.end - 1) - line(fn.getStart(source)) + 1, branches, parameters: fn.parameters.length };
}

for (const [file, name, maxLines] of [
  ["stage-runner.ts", "runStage", 150],
  ["run.ts", "runTask", 180],
  ["commands.ts", "handleStatus", 75],
]) {
  test(name + " keeps orchestration separate from detailed policy", t => {
    const { lines, branches } = measure(file, name);
    t.diagnostic(name + " " + lines + " lines, " + branches + " direct branches");
    assert.ok(lines <= maxLines, lines + " lines exceeds " + maxLines);
    assert.ok(branches <= 25, branches + " direct branches exceeds 25");
  });
}

test("role context assembly accepts one named request", () => {
  assert.equal(measure("context.ts", "prepareRoleRequest").parameters, 1);
});

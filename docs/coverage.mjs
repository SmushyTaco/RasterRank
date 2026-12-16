/** Guard public and internal declarations with the compiler AST and the TSDoc parser. */
import ts from "typescript";
import { TSDocParser } from "@microsoft/tsdoc";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const parser = new TSDocParser();
let count = 0;
const errors = [];
for (const root of ["../src", "../examples", "../tests"]) {
  for (const path of readdirSync(root, { recursive: true })) {
    if (!path.endsWith(".ts")) continue;
    const file = join(root, path);
    const text = readFileSync(file, "utf8");
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    /** Visit declarations and require summaries, parameter and return tags. */
    const visit = (node) => {
      if (
        ts.isFunctionDeclaration(node) || ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isClassDeclaration(node) ||
        ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isEnumMember(node) ||
        (ts.isVariableStatement(node) && ts.isSourceFile(node.parent))
      ) {
        const key = file + ":" + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1);
        const comment = node.jsDoc?.at(-1)?.getText(tree);
        if (!comment || comment.includes("@packageDocumentation")) {
          errors.push(key + " missing summary");
        } else {
          const ctx = parser.parseString(comment);
          if (!ctx.docComment.summarySection.nodes.length) errors.push(key + " empty summary");
          for (const msg of ctx.log.messages) errors.push(key + " " + msg.text);
          if (
            ts.isFunctionDeclaration(node) || ts.isMethodSignature(node) ||
            ts.isMethodDeclaration(node)
          ) {
            for (const p of node.parameters) {
              if (!ctx.docComment.params.tryGetBlockByName(p.name.getText(tree))) {
                errors.push(key + " missing @param " + p.name.getText(tree));
              }
            }
            if (
              !["void", "Promise<void>"].includes(node.type?.getText(tree)) &&
              !ctx.docComment.returnsBlock
            ) errors.push(key + " missing @returns");
          }
          count++;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else console.log("TSDoc checked " + count + " declarations.");

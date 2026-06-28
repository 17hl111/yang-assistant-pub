// @ts-check

/**
 * The helper finds the list node's block by tracking brace depth starting from the matched
 * line. It extracts the block text and checks for the max-elements keyword. If the keyword is
 * missing, it returns true to trigger the diagnostic.
 *
 * @type {import('../helpers')}
 */
const helpers = {
  listMissingMaxElements(node, file) {
    const lines = file.lines;
    const startLine = node.line;

    let braceCount = 0;
    let blockStart = -1;
    let blockEnd = -1;

    for (let i = startLine; i < lines.length; i++) {
      for (const ch of lines[i]) {
        if (ch === '{') {
          if (blockStart === -1) blockStart = i;
          braceCount++;
        } else if (ch === '}') {
          braceCount--;
          if (braceCount === 0) {
            blockEnd = i;
            break;
          }
        }
      }

      if (blockEnd !== -1) break;
    }

    if (blockStart === -1 || blockEnd === -1) return false;
    const blockText = lines.slice(blockStart, blockEnd + 1).join('\n');
    return !/\bmax-elements\b/.test(blockText);
  }
};

module.exports = helpers;

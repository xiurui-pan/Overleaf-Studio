const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const { findApproximateQuotedLocation } = require(path.join(repoRoot, 'out', 'collaboration', 'reviewQuotedLocation.js'));

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

function main() {
    const originalText = 'alpha@example.com';
    const mutatedText = 'alpha@ample.com';
    const documentText = [
        '\\section{Alpha}',
        mutatedText,
        'This is the alpha synthetic review anchor.',
        '',
    ].join('\n');
    const originalOffset = documentText.indexOf(mutatedText);

    const location = findApproximateQuotedLocation(documentText, originalText, originalOffset);
    assertCondition(location, 'Expected the fuzzy matcher to recover the edited quoted span');

    const resolvedText = documentText.slice(location.offset, location.offset + location.length);
    assertCondition(
        resolvedText === mutatedText,
        `Expected "${mutatedText}" but resolved "${resolvedText}"`,
    );

    const unrelated = findApproximateQuotedLocation(documentText, 'totally different sentence', originalOffset);
    assertCondition(unrelated === undefined, 'Unrelated quoted text should not resolve');

    process.stdout.write(`[review-smoke] fuzzy quoted location verification passed: ${resolvedText}\n`);
}

main();

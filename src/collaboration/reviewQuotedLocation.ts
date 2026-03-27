import { diff_match_patch } from 'diff-match-patch';

export type ApproximateQuotedLocation = {
    offset: number,
    length: number,
};

export type QuotedContext = {
    beforeContext?: string,
    afterContext?: string,
};

type DiffTuple = [number, string];
type OffsetBias = 'left' | 'right';

export type QuotedTextDiff = DiffTuple[];

function clampOffset(documentText: string, preferredOffset: number) {
    return Math.max(0, Math.min(preferredOffset, documentText.length));
}

function scanOccurrences(documentText: string, needle: string, mapOffset: (matchOffset: number) => number) {
    const offsets = new Set<number>();
    if (!needle) {
        return offsets;
    }

    let searchFrom = 0;
    while (searchFrom <= documentText.length) {
        const matchOffset = documentText.indexOf(needle, searchFrom);
        if (matchOffset < 0) {
            break;
        }
        offsets.add(mapOffset(matchOffset));
        searchFrom = matchOffset + Math.max(needle.length, 1);
    }

    return offsets;
}

function collectCandidateOffsets(
    documentText: string,
    quotedText: string,
    preferredOffset: number,
    context: QuotedContext,
) {
    const normalizedOffset = clampOffset(documentText, preferredOffset);
    const candidates = new Set<number>();
    const addCandidate = (offset: number) => {
        const clamped = clampOffset(documentText, offset);
        [0, -8, 8, -16, 16, -24, 24].forEach((delta) => {
            candidates.add(clampOffset(documentText, clamped + delta));
        });
    };

    addCandidate(normalizedOffset);
    if (quotedText && documentText.slice(normalizedOffset, normalizedOffset + quotedText.length) === quotedText) {
        return candidates;
    }

    if (quotedText) {
        for (const offset of scanOccurrences(documentText, quotedText, (matchOffset) => matchOffset)) {
            addCandidate(offset);
        }
    }

    const beforeSeed = (context.beforeContext || '').slice(-Math.min((context.beforeContext || '').length, 24));
    for (const offset of scanOccurrences(documentText, beforeSeed, (matchOffset) => matchOffset + beforeSeed.length)) {
        addCandidate(offset);
    }

    const afterSeed = (context.afterContext || '').slice(0, Math.min((context.afterContext || '').length, 24));
    for (const offset of scanOccurrences(documentText, afterSeed, (matchOffset) => matchOffset - quotedText.length)) {
        addCandidate(offset);
    }

    return candidates;
}

function resolveFuzzyOffset(
    matcher: any,
    documentText: string,
    quotedText: string,
    candidateOffset: number,
) {
    if (quotedText.length <= 32) {
        return matcher.match_main(documentText, quotedText, candidateOffset);
    }

    const prefix = quotedText.slice(0, 32);
    const prefixOffset = matcher.match_main(documentText, prefix, candidateOffset);
    if (prefixOffset >= 0) {
        return prefixOffset;
    }

    const suffix = quotedText.slice(-32);
    const suffixGuess = Math.max(0, candidateOffset + quotedText.length - suffix.length);
    const suffixOffset = matcher.match_main(documentText, suffix, suffixGuess);
    if (suffixOffset >= 0) {
        return Math.max(0, suffixOffset - (quotedText.length - suffix.length));
    }

    return -1;
}

function normalizedContextDistance(expected: string | undefined, actual: string, fromEnd: boolean) {
    if (!expected) {
        return 0;
    }

    const window = Math.min(expected.length, actual.length, 48);
    if (window <= 0) {
        return 0.5;
    }

    const left = fromEnd ? expected.slice(-window) : expected.slice(0, window);
    const right = fromEnd ? actual.slice(-window) : actual.slice(0, window);
    if (left === right) {
        return 0;
    }

    const matcher = new diff_match_patch();
    const diffs = matcher.diff_main(left, right, false);
    return matcher.diff_levenshtein(diffs) / Math.max(left.length, right.length, 1);
}

function contextPenalty(
    documentText: string,
    offset: number,
    length: number,
    context: QuotedContext,
) {
    const beforeDistance = normalizedContextDistance(
        context.beforeContext,
        documentText.slice(Math.max(0, offset - (context.beforeContext || '').length), offset),
        true,
    );
    const afterDistance = normalizedContextDistance(
        context.afterContext,
        documentText.slice(offset + length, offset + length + (context.afterContext || '').length),
        false,
    );

    const weightedBefore = context.beforeContext ? beforeDistance : 0;
    const weightedAfter = context.afterContext ? afterDistance : 0;
    const divisor = (context.beforeContext ? 1 : 0) + (context.afterContext ? 1 : 0) || 1;
    return (weightedBefore + weightedAfter) / divisor;
}

export function buildQuotedContext(documentText: string, offset: number, length: number, contextWindow: number = 48): QuotedContext {
    const safeOffset = clampOffset(documentText, offset);
    const safeEnd = clampOffset(documentText, safeOffset + Math.max(0, length));
    return {
        beforeContext: documentText.slice(Math.max(0, safeOffset - contextWindow), safeOffset),
        afterContext: documentText.slice(safeEnd, Math.min(documentText.length, safeEnd + contextWindow)),
    };
}

export function findApproximateQuotedLocation(
    documentText: string,
    quotedText: string,
    preferredOffset: number,
    context: QuotedContext = {},
): ApproximateQuotedLocation | undefined {
    const candidates = collectCandidateOffsets(documentText, quotedText, preferredOffset, context);
    if (candidates.size === 0) {
        return undefined;
    }

    if (!quotedText) {
        let bestOffset: number | undefined;
        let bestPenalty = Number.POSITIVE_INFINITY;
        for (const candidateOffset of candidates) {
            const penalty = contextPenalty(documentText, candidateOffset, 0, context);
            if (penalty < bestPenalty) {
                bestPenalty = penalty;
                bestOffset = candidateOffset;
            }
        }
        return bestOffset === undefined ? undefined : { offset: bestOffset, length: 0 };
    }

    const matcher = new diff_match_patch();
    matcher.Match_Threshold = 0.8;
    matcher.Match_Distance = Math.max(documentText.length, 1024);

    let bestOffset: number | undefined;
    let bestLength = quotedText.length;
    let bestScore = Number.POSITIVE_INFINITY;
    const baseLength = quotedText.length;
    const slack = Math.min(64, Math.max(8, Math.floor(baseLength * 0.6)));

    for (const candidateOffset of candidates) {
        const fuzzyOffset = resolveFuzzyOffset(matcher, documentText, quotedText, candidateOffset);
        const resolvedOffset = fuzzyOffset >= 0 ? fuzzyOffset : candidateOffset;
        const maxLength = Math.min(documentText.length - resolvedOffset, baseLength + slack);
        const minLength = Math.max(1, Math.min(baseLength, maxLength) - slack);

        for (let candidateLength = minLength; candidateLength <= maxLength; candidateLength += 1) {
            const candidateText = documentText.slice(resolvedOffset, resolvedOffset + candidateLength);
            const diffs = matcher.diff_main(quotedText, candidateText, false);
            const distance = matcher.diff_levenshtein(diffs);
            const normalizedDistance = distance / Math.max(baseLength, candidateLength, 1);
            const lengthPenalty = Math.abs(candidateLength - baseLength) / Math.max(baseLength, 1) / 10;
            const score = normalizedDistance +
                lengthPenalty +
                (contextPenalty(documentText, resolvedOffset, candidateLength, context) * 0.65);
            if (score < bestScore) {
                bestScore = score;
                bestOffset = resolvedOffset;
                bestLength = candidateLength;
            }
        }
    }

    const maxScore = context.beforeContext || context.afterContext ? 0.72 : 0.45;
    if (bestOffset === undefined || bestScore > maxScore) {
        return undefined;
    }

    return {
        offset: bestOffset,
        length: bestLength,
    };
}

function insertedLengthAfterDiffIndex(diffs: DiffTuple[], index: number) {
    let inserted = 0;
    for (let lookahead = index + 1; lookahead < diffs.length; lookahead += 1) {
        if (diffs[lookahead][0] !== 1) {
            break;
        }
        inserted += diffs[lookahead][1].length;
    }
    return inserted;
}

function mapOffsetThroughDiff(diffs: DiffTuple[], offset: number, bias: OffsetBias) {
    let oldCursor = 0;
    let newCursor = 0;

    for (let index = 0; index < diffs.length; index += 1) {
        const [operation, text] = diffs[index];
        const length = text.length;

        if (operation === 0) {
            if (offset <= oldCursor + length) {
                return newCursor + Math.max(0, offset - oldCursor);
            }
            oldCursor += length;
            newCursor += length;
            continue;
        }

        if (operation === -1) {
            const deletedEnd = oldCursor + length;
            if (offset <= deletedEnd) {
                return bias === 'right' ? newCursor + insertedLengthAfterDiffIndex(diffs, index) : newCursor;
            }
            oldCursor = deletedEnd;
            continue;
        }

        if (offset === oldCursor && bias === 'right') {
            newCursor += length;
            continue;
        }
        newCursor += length;
    }

    return newCursor;
}

export function rebaseQuotedLocationThroughDiff(
    previousText: string,
    nextText: string,
    offset: number,
    length: number,
): ApproximateQuotedLocation | undefined {
    const diffs = computeQuotedTextDiff(previousText, nextText);
    return rebaseQuotedLocationThroughComputedDiff(previousText.length, nextText, diffs, offset, length);
}

export function computeQuotedTextDiff(previousText: string, nextText: string): QuotedTextDiff {
    const matcher = new diff_match_patch();
    return matcher.diff_main(previousText, nextText, false) as DiffTuple[];
}

export function rebaseQuotedLocationThroughComputedDiff(
    previousTextLength: number,
    nextText: string,
    diffs: QuotedTextDiff,
    offset: number,
    length: number,
): ApproximateQuotedLocation | undefined {
    const safeOffset = Math.max(0, Math.min(offset, previousTextLength));
    const safeLength = Math.max(0, Math.min(length, previousTextLength - safeOffset));

    const nextStart = clampOffset(nextText, mapOffsetThroughDiff(diffs, safeOffset, 'left'));
    const nextEnd = clampOffset(nextText, mapOffsetThroughDiff(diffs, safeOffset + safeLength, 'right'));
    const normalizedEnd = Math.max(nextStart, nextEnd);

    return {
        offset: nextStart,
        length: normalizedEnd - nextStart,
    };
}

import { diff_match_patch } from 'diff-match-patch';

export type ApproximateQuotedLocation = {
    offset: number,
    length: number,
};

function clampOffset(documentText: string, preferredOffset: number) {
    return Math.max(0, Math.min(preferredOffset, documentText.length));
}

function findBestQuotedOffset(documentText: string, quotedText: string, preferredOffset: number) {
    const normalizedOffset = clampOffset(documentText, preferredOffset);
    if (!quotedText) {
        return normalizedOffset;
    }

    if (documentText.slice(normalizedOffset, normalizedOffset + quotedText.length) === quotedText) {
        return normalizedOffset;
    }

    let bestOffset: number | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    let searchFrom = 0;
    while (searchFrom <= documentText.length) {
        const matchOffset = documentText.indexOf(quotedText, searchFrom);
        if (matchOffset < 0) {
            break;
        }

        const distance = Math.abs(matchOffset - normalizedOffset);
        if (distance < bestDistance) {
            bestOffset = matchOffset;
            bestDistance = distance;
        }

        searchFrom = matchOffset + Math.max(quotedText.length, 1);
    }

    return bestOffset ?? normalizedOffset;
}

export function findApproximateQuotedLocation(
    documentText: string,
    quotedText: string,
    preferredOffset: number,
): ApproximateQuotedLocation | undefined {
    const approximateOffset = findBestQuotedOffset(documentText, quotedText, preferredOffset);
    if (approximateOffset === undefined) {
        return undefined;
    }

    if (!quotedText) {
        return { offset: approximateOffset, length: 0 };
    }

    const matcher = new diff_match_patch();
    matcher.Match_Threshold = 0.75;
    matcher.Match_Distance = Math.max(documentText.length, 1024);
    const fuzzyOffset = matcher.match_main(documentText, quotedText, approximateOffset);
    const resolvedOffset = fuzzyOffset >= 0 ? fuzzyOffset : approximateOffset;
    const baseLength = quotedText.length;
    const slack = Math.min(48, Math.max(6, Math.floor(baseLength * 0.5)));
    const maxLength = Math.min(documentText.length - resolvedOffset, baseLength + slack);
    const minLength = Math.max(1, Math.min(baseLength, maxLength) - slack);

    let bestLength = Math.min(baseLength, maxLength);
    let bestScore = Number.POSITIVE_INFINITY;
    for (let candidateLength = minLength; candidateLength <= maxLength; candidateLength += 1) {
        const candidateText = documentText.slice(resolvedOffset, resolvedOffset + candidateLength);
        const diffs = matcher.diff_main(quotedText, candidateText, false);
        const distance = matcher.diff_levenshtein(diffs);
        const normalizedDistance = distance / Math.max(baseLength, candidateLength, 1);
        const lengthPenalty = Math.abs(candidateLength - baseLength) / Math.max(baseLength, 1) / 10;
        const score = normalizedDistance + lengthPenalty;
        if (score < bestScore) {
            bestScore = score;
            bestLength = candidateLength;
        }
    }

    if (bestScore > 0.45) {
        return undefined;
    }

    return {
        offset: resolvedOffset,
        length: bestLength,
    };
}

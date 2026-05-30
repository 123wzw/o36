const path = require('path');
const fs = require('fs');

let nativeModule;
try {
    nativeModule = require(path.join(__dirname, '../../build/Release/sequence_decoder.node'));
} catch {
    try {
        nativeModule = require(path.join(__dirname, '../../build/Debug/sequence_decoder.node'));
    } catch (err) {
        console.warn('Native module sequence_decoder not available, using JS fallback:', err.message);
        nativeModule = null;
    }
}

function jsFallbackDecodeFasta(filePath) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const records = [];
    let current = null;

    for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        if (line.startsWith('>') || line.startsWith(';')) {
            if (current) records.push(current);
            current = { header: line.substring(1), sequence: '' };
        } else if (current) {
            current.sequence += line.trim();
        }
    }
    if (current) records.push(current);

    return records.map(rec => processSequenceStats(rec.header, rec.sequence));
}

function processSequenceStats(header, sequence) {
    const seq = sequence.toUpperCase();
    const comp = { A: 0, T: 0, G: 0, C: 0, N: 0 };
    const codonCounts = new Map();

    for (let i = 0; i < seq.length; i++) {
        const ch = seq[i];
        if (comp[ch] !== undefined) comp[ch]++;
        else comp.N++;
    }

    for (let i = 0; i + 2 < seq.length; i += 3) {
        const codon = seq.substring(i, i + 3);
        codonCounts.set(codon, (codonCounts.get(codon) || 0) + 1);
    }

    const total = seq.length;
    const gc = comp.G + comp.C;

    const codonKeys = [];
    const codonValues = [];
    for (const [k, v] of codonCounts) {
        codonKeys.push(k);
        codonValues.push(v);
    }

    return {
        header: header,
        sequenceLength: total,
        gcContent: total > 0 ? (gc / total * 100) : 0,
        gcCount: gc,
        atCount: comp.A + comp.T,
        nCount: comp.N,
        baseComposition: comp,
        codonUsage: { keys: codonKeys, values: codonValues }
    };
}

function jsFallbackDecodeFastaStream(filePath, callback, options = {}) {
    const recordsPerCallback = options.recordsPerCallback || 10;
    const chunkSize = options.chunkSize || 64 * 1024;

    let cancelled = false;
    const cancelObj = {
        cancel: () => { cancelled = true; }
    };

    process.nextTick(async () => {
        try {
            const stat = fs.statSync(filePath);
            const fileSize = stat.size;
            const stream = fs.createReadStream(filePath, {
                highWaterMark: chunkSize,
                encoding: 'utf-8'
            });

            let buffer = '';
            let current = null;
            let batch = [];
            let processedRecords = 0;
            let bytesRead = 0;

            const finalizeCurrent = () => {
                if (!current) return null;
                const seqLen = current.length;
                const comp = { A: current.base_a, T: current.base_t, G: current.base_g, C: current.base_c, N: current.base_n };
                const codonCounts = current.codonCounts;
                const total = seqLen;
                const gc = comp.G + comp.C;

                const codonKeys = [];
                const codonValues = [];
                for (const [k, v] of codonCounts) {
                    codonKeys.push(k);
                    codonValues.push(v);
                }

                return {
                    header: current.header,
                    sequenceLength: total,
                    gcContent: total > 0 ? (gc / total * 100) : 0,
                    gcCount: gc,
                    atCount: comp.A + comp.T,
                    nCount: comp.N,
                    baseComposition: comp,
                    codonUsage: { keys: codonKeys, values: codonValues }
                };
            };

            const processLine = (line) => {
                if (!line) return null;
                if (line.startsWith('>') || line.startsWith(';')) {
                    const result = finalizeCurrent();
                    current = {
                        header: line.substring(1),
                        length: 0,
                        base_a: 0, base_t: 0, base_g: 0, base_c: 0, base_n: 0,
                        codonCounts: new Map(),
                        codonBuffer: [],
                        codonPos: 0
                    };
                    return result;
                } else if (current) {
                    for (const ch of line) {
                        const uc = ch.toUpperCase();
                        switch (uc) {
                            case 'A': current.base_a++; break;
                            case 'T': current.base_t++; break;
                            case 'G': current.base_g++; break;
                            case 'C': current.base_c++; break;
                            default: current.base_n++; continue;
                        }
                        current.length++;

                        if (current.codonPos < 3) {
                            current.codonBuffer[current.codonPos] = uc;
                            current.codonPos++;
                            if (current.codonPos === 3) {
                                const codon = current.codonBuffer.join('');
                                current.codonCounts.set(codon, (current.codonCounts.get(codon) || 0) + 1);
                                current.codonPos = 0;
                                current.codonBuffer = [];
                            }
                        }
                    }
                }
                return null;
            };

            for await (const chunk of stream) {
                if (cancelled) {
                    stream.destroy();
                    callback(new Error('Cancelled'), null, null);
                    return;
                }

                bytesRead += chunk.length;
                buffer += chunk;

                let lineEnd;
                while ((lineEnd = buffer.indexOf('\n')) !== -1) {
                    let line = buffer.substring(0, lineEnd).trim();
                    buffer = buffer.substring(lineEnd + 1);

                    const result = processLine(line);
                    if (result) {
                        batch.push(result);
                        processedRecords++;

                        if (batch.length >= recordsPerCallback) {
                            const progress = fileSize > 0 ? (bytesRead / fileSize * 100) : 0;
                            callback(null, batch, { percent: progress, recordsProcessed, done: false });
                            batch = [];
                        }
                    }
                }
            }

            const lastResult = finalizeCurrent();
            if (lastResult) {
                batch.push(lastResult);
                processedRecords++;
            }

            if (batch.length > 0) {
                callback(null, batch, { percent: 100, recordsProcessed, done: true });
            } else {
                callback(null, [], { percent: 100, recordsProcessed, done: true });
            }

        } catch (err) {
            callback(err, null, null);
        }
    });

    return cancelObj;
}

function jsFallbackCompareSequences(ref, alt) {
    const variants = [];
    const minLen = Math.min(ref.length, alt.length);
    for (let i = 0; i < minLen; i++) {
        if (ref[i].toUpperCase() !== alt[i].toUpperCase()) {
            variants.push({
                position: String(i + 1),
                ref: ref[i].toUpperCase(),
                alt: alt[i].toUpperCase(),
                quality: '.',
                filter: 'PASS'
            });
        }
    }
    if (ref.length !== alt.length) {
        const pos = minLen + 1;
        variants.push({
            position: String(pos),
            ref: minLen < ref.length ? ref.substring(minLen) : '-',
            alt: minLen < alt.length ? alt.substring(minLen) : '-',
            quality: '.',
            filter: 'INDEL'
        });
    }
    return variants;
}

function jsFallbackReverseComplement(seq) {
    const comp = { A: 'T', T: 'A', G: 'C', C: 'G', a: 't', t: 'a', g: 'c', c: 'g' };
    return seq.split('').reverse().map(ch => comp[ch] || 'N').join('');
}

module.exports = {
    decodeFasta(filePath) {
        if (nativeModule) return nativeModule.decodeFasta(filePath);
        return jsFallbackDecodeFasta(filePath);
    },

    decodeFastaStream(filePath, callback, options) {
        if (nativeModule && nativeModule.decodeFastaStream) {
            return nativeModule.decodeFastaStream(filePath, callback, options);
        }
        return jsFallbackDecodeFastaStream(filePath, callback, options);
    },

    compareSequences(ref, alt) {
        if (nativeModule) return nativeModule.compareSequences(ref, alt);
        return jsFallbackCompareSequences(ref, alt);
    },

    reverseComplement(seq) {
        if (nativeModule) return nativeModule.reverseComplement(seq);
        return jsFallbackReverseComplement(seq);
    }
};

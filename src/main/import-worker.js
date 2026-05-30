const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const decoder = require(path.join(__dirname, '../native'));
const db = require(path.join(__dirname, 'database'));

const { filePaths, options, dbPath } = workerData;
const DB_BATCH_SIZE = 500;
const DECODER_BATCH_SIZE = 20;

let currentCancelObj = null;
let isCancelled = false;

parentPort.on('message', (msg) => {
    if (msg && msg.type === 'cancel') {
        isCancelled = true;
        if (currentCancelObj && typeof currentCancelObj.cancel === 'function') {
            currentCancelObj.cancel();
        }
    }
});

function sendProgress(data) {
    if (parentPort) parentPort.postMessage({ type: 'progress', ...data });
}

function sendResult(data) {
    if (parentPort) parentPort.postMessage({ type: 'result', ...data });
}

function sendError(error) {
    if (parentPort) parentPort.postMessage({
        type: 'error',
        error: error.message || String(error)
    });
}

async function processSingleFile(filePath, options, fileIndex, totalFiles) {
    return new Promise((resolve, reject) => {
        try {
            const fileName = path.basename(filePath);
            const fileSize = fs.statSync(filePath).size;

            const sampleId = db.createSample(
                fileName,
                filePath,
                options?.species || null,
                options?.description || null
            );

            let totalRecords = 0;
            let pendingSequenceData = [];
            let pendingLabels = [];

            const sendFileProgress = (percent, records, done) => {
                const overallPercent = ((fileIndex + (done ? 1 : percent / 100)) / totalFiles) * 100;
                sendProgress({
                    fileIndex,
                    totalFiles,
                    fileName,
                    filePercent: percent,
                    recordsProcessed: records,
                    overallPercent: Math.min(100, overallPercent),
                    currentFile: fileName,
                    done: false
                });
            };

            currentCancelObj = decoder.decodeFastaStream(
                filePath,
                (err, records, progress) => {
                    if (isCancelled) {
                        reject(new Error('Cancelled'));
                        return;
                    }

                    if (err) {
                        if (err.message === 'Cancelled') {
                            reject(err);
                        } else {
                            reject(err);
                        }
                        return;
                    }

                    if (records && records.length > 0) {
                        for (const record of records) {
                            pendingSequenceData.push(record);
                            totalRecords++;

                            if (pendingSequenceData.length >= DB_BATCH_SIZE) {
                                try {
                                    db.batchInsertSequenceData(sampleId, pendingSequenceData);
                                    pendingSequenceData = [];
                                    global.gc && global.gc();
                                } catch (e) {
                                    reject(e);
                                    return;
                                }
                            }
                        }
                    }

                    if (progress) {
                        sendFileProgress(progress.percent, progress.recordsProcessed, false);

                        if (progress.done) {
                            try {
                                if (pendingSequenceData.length > 0) {
                                    db.batchInsertSequenceData(sampleId, pendingSequenceData);
                                    pendingSequenceData = [];
                                }

                                db.aggregateSampleStats(sampleId);

                                const result = {
                                    id: sampleId,
                                    name: fileName,
                                    filePath,
                                    fileSize,
                                    recordCount: totalRecords
                                };

                                sendFileProgress(100, totalRecords, true);
                                resolve(result);
                            } catch (e) {
                                reject(e);
                            }
                        }
                    }
                },
                {
                    recordsPerCallback: DECODER_BATCH_SIZE,
                    chunkSize: 256 * 1024
                }
            );
        } catch (e) {
            reject(e);
        }
    });
}

async function run() {
    try {
        db.setDbPath(dbPath);
        db.initDatabase();

        const results = [];
        for (let i = 0; i < filePaths.length; i++) {
            if (isCancelled) {
                sendError(new Error('Import cancelled by user'));
                return;
            }

            const filePath = filePaths[i];
            try {
                const result = await processSingleFile(filePath, options, i, filePaths.length);
                results.push(result);
            } catch (err) {
                if (err.message === 'Cancelled') {
                    sendError(err);
                    return;
                }
                results.push({
                    filePath,
                    error: err.message
                });
            }

            global.gc && global.gc();
        }

        db.vacuumDatabase();
        sendResult({ success: true, samples: results });
    } catch (err) {
        sendError(err);
    } finally {
        db.closeDatabase();
    }
}

run().catch(sendError);

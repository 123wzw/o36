const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const db = require('./database');
const decoder = require('../native');

app.commandLine.appendSwitch('js-flags', '--max-old-space-size=16384 --max-semi-space-size=1024 --expose-gc');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

let mainWindow = null;
let activeImportWorker = null;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 1024,
        minHeight: 680,
        title: 'Gene Sequencing Visualizer',
        backgroundColor: '#0f1117',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

    mainWindow.webContents.on('did-finish-load', () => {
        setInterval(() => {
            if (global.gc) global.gc();
        }, 30000);
    });
}

app.whenReady().then(() => {
    db.initDatabase();
    registerIpcHandlers();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (activeImportWorker) {
        activeImportWorker.postMessage({ type: 'cancel' });
        activeImportWorker = null;
    }
    db.closeDatabase();
    if (process.platform !== 'darwin') app.quit();
});

function sendToRenderer(channel, data) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, data);
    }
}

function runImportWorker(filePaths, options) {
    return new Promise((resolve, reject) => {
        if (activeImportWorker) {
            reject(new Error('Another import is already in progress'));
            return;
        }

        const dbPath = path.join(app.getPath('userData'), 'gene_sequencing.db');

        try {
            activeImportWorker = new Worker(path.join(__dirname, 'import-worker.js'), {
                workerData: {
                    filePaths,
                    options,
                    dbPath
                }
            });
        } catch (err) {
            reject(err);
            return;
        }

        let finalResult = null;
        let finalError = null;

        activeImportWorker.on('message', (msg) => {
            if (!msg) return;

            switch (msg.type) {
                case 'progress':
                    sendToRenderer('import:progress', msg);
                    break;
                case 'result':
                    finalResult = msg;
                    break;
                case 'error':
                    finalError = new Error(msg.error);
                    break;
            }
        });

        activeImportWorker.on('error', (err) => {
            finalError = err;
        });

        activeImportWorker.on('exit', (code) => {
            activeImportWorker = null;
            if (finalError) {
                reject(finalError);
            } else if (finalResult) {
                resolve(finalResult);
            } else if (code !== 0) {
                reject(new Error(`Worker exited with code ${code}`));
            } else {
                resolve({ success: true, samples: [] });
            }
        });
    });
}

function registerIpcHandlers() {
    ipcMain.handle('import:stream', async (event, options) => {
        if (activeImportWorker) {
            return { success: false, message: 'Another import is in progress' };
        }

        const result = await dialog.showOpenDialog(mainWindow, {
            title: '导入 FASTA 文件',
            filters: [
                { name: 'FASTA', extensions: ['fasta', 'fa', 'fna', 'fas'] },
                { name: '所有文件', extensions: ['*'] }
            ],
            properties: ['multiSelections', 'openFile']
        });
        if (result.canceled) return { success: false, message: '取消选择' };

        const totalSize = result.filePaths.reduce((sum, f) => {
            try { return sum + fs.statSync(f).size; } catch { return sum; }
        }, 0);

        const LARGE_FILE_THRESHOLD = 500 * 1024 * 1024;

        if (totalSize > LARGE_FILE_THRESHOLD) {
            try {
                const workerResult = await runImportWorker(result.filePaths, options);
                return workerResult;
            } catch (err) {
                return { success: false, message: err.message };
            }
        } else {
            const importedSamples = [];
            for (const filePath of result.filePaths) {
                try {
                    const decoded = decoder.decodeFasta(filePath);
                    const fileName = path.basename(filePath);
                    const sampleId = db.createSample(
                        fileName,
                        filePath,
                        options?.species || null,
                        options?.description || null
                    );

                    for (let i = 0; i < decoded.length; i += db.BATCH_SIZE) {
                        const batch = decoded.slice(i, i + db.BATCH_SIZE);
                        db.batchInsertSequenceData(sampleId, batch);
                    }

                    db.aggregateSampleStats(sampleId);
                    importedSamples.push({ id: sampleId, name: fileName, recordCount: decoded.length });
                } catch (err) {
                    importedSamples.push({ filePath, error: err.message });
                }
            }
            return { success: true, samples: importedSamples };
        }
    });

    ipcMain.handle('import:cancel', async () => {
        if (activeImportWorker) {
            activeImportWorker.postMessage({ type: 'cancel' });
            return { success: true };
        }
        return { success: false, message: 'No active import' };
    });

    ipcMain.handle('import:fasta', async (event, options) => {
        return ipcMain._invokeHandlers.get('import:stream')(event, options);
    });

    ipcMain.handle('import:batch', async (event, filePaths, options) => {
        if (!filePaths || !filePaths.length) {
            return { success: false, message: 'No files provided' };
        }

        try {
            const workerResult = await runImportWorker(filePaths, options);
            return workerResult;
        } catch (err) {
            return { success: false, message: err.message };
        }
    });

    ipcMain.handle('sample:list', () => {
        return db.listSamples();
    });

    ipcMain.handle('sample:get', (event, id) => {
        return db.getSample(id);
    });

    ipcMain.handle('sample:delete', (event, id) => {
        db.deleteSample(id);
        return { success: true };
    });

    ipcMain.handle('label:set', (event, sampleId, key, value) => {
        db.setLabel(sampleId, key, value);
        return { success: true };
    });

    ipcMain.handle('label:get', (event, sampleId) => {
        return db.getLabels(sampleId);
    });

    ipcMain.handle('label:delete', (event, sampleId, key) => {
        db.deleteLabel(sampleId, key);
        return { success: true };
    });

    ipcMain.handle('sequence:get', (event, sampleId) => {
        return db.getSequenceData(sampleId);
    });

    ipcMain.handle('variant:get', (event, sampleId) => {
        return db.getVariants(sampleId);
    });

    ipcMain.handle('variant:stats', (event, sampleId) => {
        return db.getVariantStats(sampleId);
    });

    ipcMain.handle('decoder:reverseComplement', (event, seq) => {
        return decoder.reverseComplement(seq);
    });

    ipcMain.handle('decoder:compare', (event, ref, alt) => {
        return decoder.compareSequences(ref, alt);
    });

    ipcMain.handle('decoder:decodeFile', (event, filePath) => {
        return decoder.decodeFasta(filePath);
    });

    ipcMain.handle('decoder:stream', (event, filePath, options) => {
        const cancelObj = decoder.decodeFastaStream(
            filePath,
            (err, records, progress) => {
                if (err) {
                    sendToRenderer('decoder:stream:error', { error: err.message });
                    return;
                }
                sendToRenderer('decoder:stream:data', { records, progress });
                if (progress && progress.done) {
                    sendToRenderer('decoder:stream:done', { progress });
                }
            },
            options
        );
        return { canCancel: !!cancelObj.cancel };
    });

    ipcMain.handle('memory:gc', () => {
        if (global.gc) {
            global.gc();
            return { success: true };
        }
        return { success: false, message: 'GC not exposed' };
    });

    ipcMain.handle('memory:stats', () => {
        const mem = process.memoryUsage();
        return {
            heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
            rss: Math.round(mem.rss / 1024 / 1024),
            external: Math.round(mem.external / 1024 / 1024),
            arrayBuffers: Math.round(mem.arrayBuffers / 1024 / 1024)
        };
    });
}

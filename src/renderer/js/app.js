const echarts = require('echarts');

const api = window.geneAPI;

let charts = {};
let currentSampleId = null;
let importProgressCleanup = null;
let memoryMonitorInterval = null;

document.addEventListener('DOMContentLoaded', () => {
    initNavigation();
    initImportPanel();
    initSamplePanel();
    initVariantPanel();
    initToolsPanel();
    initProgressListeners();
    loadDashboard();
});

function initNavigation() {
    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
            item.classList.add('active');
            const viewId = item.dataset.view;
            document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
            document.getElementById(`view-${viewId}`).classList.add('active');
            if (viewId === 'dashboard') loadDashboard();
            if (viewId === 'samples') loadSamples();
        });
    });
}

function initProgressListeners() {
    importProgressCleanup = api.onImportProgress((progress) => {
        updateProgressDisplay(progress);
    });
}

function startMemoryMonitor() {
    stopMemoryMonitor();
    memoryMonitorInterval = setInterval(async () => {
        try {
            const stats = await api.getMemoryStats();
            document.getElementById('memory-used').textContent = stats.rss;
        } catch {}
    }, 1000);
}

function stopMemoryMonitor() {
    if (memoryMonitorInterval) {
        clearInterval(memoryMonitorInterval);
        memoryMonitorInterval = null;
    }
}

function updateProgressDisplay(progress) {
    document.getElementById('progress-file-name').textContent = progress.currentFile || '处理中...';
    document.getElementById('progress-percent').textContent = progress.overallPercent.toFixed(1) + '%';
    document.getElementById('progress-fill').style.width = progress.overallPercent + '%';
    document.getElementById('progress-records').textContent = (progress.recordsProcessed || 0) + ' 条记录已处理';
    if (progress.totalFiles !== undefined) {
        document.getElementById('progress-file-index').textContent =
            `文件 ${(progress.fileIndex || 0) + 1} / ${progress.totalFiles}`;
    }
}

function initImportPanel() {
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('file-input');
    const btnImport = document.getElementById('btn-import');
    const btnCancel = document.getElementById('btn-cancel-import');

    dropzone.addEventListener('click', () => fileInput.click());

    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
    });

    dropzone.addEventListener('dragleave', () => {
        dropzone.classList.remove('dragover');
    });

    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        if (e.dataTransfer.files.length) handleImport(e.dataTransfer.files);
    });

    fileInput.addEventListener('change', () => {
        if (fileInput.files.length) handleImport(fileInput.files);
    });

    btnImport.addEventListener('click', () => fileInput.click());

    btnCancel.addEventListener('click', async () => {
        await api.cancelImport();
    });
}

async function handleImport(files) {
    const species = document.getElementById('import-species').value;
    const description = document.getElementById('import-description').value;
    const progressDiv = document.getElementById('import-progress');
    const resultsDiv = document.getElementById('import-results');
    const resultsList = document.getElementById('import-results-list');
    const btnImport = document.getElementById('btn-import');
    const btnCancel = document.getElementById('btn-cancel-import');
    const dropzone = document.getElementById('dropzone');

    dropzone.style.opacity = '0.5';
    dropzone.style.pointerEvents = 'none';
    btnImport.disabled = true;
    btnCancel.hidden = false;
    progressDiv.hidden = false;
    resultsDiv.hidden = true;
    document.getElementById('progress-fill').style.width = '0%';
    document.getElementById('progress-percent').textContent = '0%';

    startMemoryMonitor();

    try {
        const result = await api.importFasta({ species, description });

        resultsDiv.hidden = false;
        resultsList.innerHTML = '';

        if (result.success && result.samples) {
            for (const sample of result.samples) {
                const div = document.createElement('div');
                if (sample.error) {
                    div.className = 'result-item error';
                    div.innerHTML = `<span>${sample.filePath}: 失败</span><span class="text-danger">${sample.error}</span>`;
                } else {
                    div.className = 'result-item success';
                    div.innerHTML = `<span>${sample.name}</span><span>${sample.recordCount} 条记录已导入</span>`;
                }
                resultsList.appendChild(div);
            }
        } else if (result.message) {
            const div = document.createElement('div');
            div.className = 'result-item error';
            div.innerHTML = `<span>导入失败</span><span class="text-danger">${result.message}</span>`;
            resultsList.appendChild(div);
        }
        loadDashboard();
    } catch (err) {
        resultsDiv.hidden = false;
        resultsList.innerHTML = '';
        const div = document.createElement('div');
        div.className = 'result-item error';
        div.innerHTML = `<span>导入失败</span><span class="text-danger">${err.message || String(err)}</span>`;
        resultsList.appendChild(div);
    } finally {
        stopMemoryMonitor();
        dropzone.style.opacity = '1';
        dropzone.style.pointerEvents = 'auto';
        btnImport.disabled = false;
        btnCancel.hidden = true;
        progressDiv.hidden = true;
        document.getElementById('progress-fill').style.width = '0%';
    }
}

async function loadDashboard() {
    const samples = await api.listSamples();
    document.getElementById('stat-samples').textContent = samples.length;

    let totalVariants = 0;
    let totalLabels = 0;
    let totalSequences = 0;
    const gcValues = [];
    const baseTotals = { A: 0, T: 0, G: 0, C: 0 };

    for (const sample of samples) {
        const labels = await api.getLabels(sample.id);
        totalLabels += labels.length;

        const seqs = await api.getSequenceData(sample.id);
        totalSequences += seqs.length;

        const stats = await api.getVariantStats(sample.id);
        totalVariants += stats.total;

        for (const label of labels) {
            if (label.label_key === 'gc_content') gcValues.push(parseFloat(label.label_value));
            if (label.label_key.startsWith('base_')) {
                const base = label.label_key.replace('base_', '');
                if (baseTotals[base] !== undefined) baseTotals[base] += parseInt(label.label_value) || 0;
            }
        }
    }

    document.getElementById('stat-variants').textContent = totalVariants;
    document.getElementById('stat-labels').textContent = totalLabels;
    document.getElementById('stat-sequences').textContent = totalSequences;

    renderGcDistribution(gcValues);
    renderBaseOverview(baseTotals);
}

function renderGcDistribution(gcValues) {
    const el = document.getElementById('chart-gc-distribution');
    if (!gcValues.length) {
        el.innerHTML = '<p class="empty-state">暂无数据</p>';
        return;
    }
    disposeChart('gc-dist');
    const chart = echarts.init(el);
    charts['gc-dist'] = chart;

    const bins = [];
    for (let i = 0; i <= 100; i += 5) bins.push({ min: i, max: i + 5, count: 0 });
    for (const v of gcValues) {
        const idx = Math.min(Math.floor(v / 5), bins.length - 1);
        bins[idx].count++;
    }

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        xAxis: {
            type: 'category',
            data: bins.map(b => `${b.min}-${b.max}%`),
            axisLabel: { color: '#9ca3b8', fontSize: 10 },
            axisLine: { lineStyle: { color: '#2e3348' } }
        },
        yAxis: {
            type: 'value',
            axisLabel: { color: '#9ca3b8' },
            splitLine: { lineStyle: { color: '#2e3348' } }
        },
        series: [{
            type: 'bar',
            data: bins.map(b => b.count),
            itemStyle: {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: '#6c5ce7' },
                    { offset: 1, color: '#00cec9' }
                ]),
                borderRadius: [4, 4, 0, 0]
            }
        }],
        grid: { left: 40, right: 20, top: 10, bottom: 40 }
    });
}

function renderBaseOverview(baseTotals) {
    const el = document.getElementById('chart-base-overview');
    const total = Object.values(baseTotals).reduce((s, v) => s + v, 0);
    if (!total) {
        el.innerHTML = '<p class="empty-state">暂无数据</p>';
        return;
    }
    disposeChart('base-overview');
    const chart = echarts.init(el);
    charts['base-overview'] = chart;

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
        series: [{
            type: 'pie',
            radius: ['40%', '70%'],
            data: [
                { value: baseTotals.A, name: 'A (腺嘌呤)', itemStyle: { color: '#ff6b6b' } },
                { value: baseTotals.T, name: 'T (胸腺嘧啶)', itemStyle: { color: '#feca57' } },
                { value: baseTotals.G, name: 'G (鸟嘌呤)', itemStyle: { color: '#00cec9' } },
                { value: baseTotals.C, name: 'C (胞嘧啶)', itemStyle: { color: '#6c5ce7' } }
            ],
            label: { color: '#9ca3b8', fontSize: 11 },
            emphasis: { itemStyle: { shadowBlur: 10, shadowColor: 'rgba(0,0,0,0.5)' } }
        }]
    });
}

async function initSamplePanel() {
    document.getElementById('btn-delete-sample').addEventListener('click', async () => {
        if (!currentSampleId) return;
        await api.deleteSample(currentSampleId);
        currentSampleId = null;
        document.getElementById('sample-detail').hidden = true;
        loadSamples();
        loadDashboard();
    });

    document.getElementById('sample-search').addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase();
        document.querySelectorAll('.sample-card').forEach(card => {
            const name = card.dataset.name?.toLowerCase() || '';
            card.style.display = name.includes(query) ? '' : 'none';
        });
    });
}

async function loadSamples() {
    const samples = await api.listSamples();
    const list = document.getElementById('sample-list');

    if (!samples.length) {
        list.innerHTML = '<p class="empty-state">暂无样本数据，请先导入 FASTA 文件</p>';
        return;
    }

    list.innerHTML = '';
    for (const sample of samples) {
        const card = document.createElement('div');
        card.className = 'sample-card';
        card.dataset.name = sample.name;
        card.dataset.id = sample.id;
        card.innerHTML = `
            <div class="sample-card-header">
                <span class="sample-card-name">${escapeHtml(sample.name)}</span>
            </div>
            <div class="sample-card-meta">
                ${sample.species ? `物种: ${escapeHtml(sample.species)} · ` : ''}
                ${sample.created_at ? new Date(sample.created_at).toLocaleString('zh-CN') : ''}
            </div>
        `;
        card.addEventListener('click', () => selectSample(sample.id));
        list.appendChild(card);
    }
}

async function selectSample(id) {
    currentSampleId = id;
    document.querySelectorAll('.sample-card').forEach(c => {
        c.classList.toggle('selected', parseInt(c.dataset.id) === id);
    });
    document.getElementById('sample-detail').hidden = false;

    const sample = await api.getSample(id);
    const labels = await api.getLabels(id);
    const sequences = await api.getSequenceData(id);

    document.getElementById('detail-name').textContent = sample.name;

    const metaDiv = document.getElementById('detail-meta');
    metaDiv.innerHTML = '';
    const metaItems = [
        { label: '物种', value: sample.species || '未指定' },
        { label: '序列数', value: sequences.length },
        { label: '文件路径', value: sample.file_path }
    ];
    for (const item of metaItems) {
        metaDiv.innerHTML += `<div class="meta-item"><div class="meta-item-label">${item.label}</div><div class="meta-item-value">${escapeHtml(String(item.value))}</div></div>`;
    }

    const labelsDiv = document.getElementById('detail-labels');
    labelsDiv.innerHTML = '';
    for (const label of labels) {
        labelsDiv.innerHTML += `<span class="label-tag">${escapeHtml(label.label_key)}: ${escapeHtml(label.label_value)}</span>`;
    }

    renderSampleBaseChart(labels);
    renderSampleCodonChart(sequences);
}

function renderSampleBaseChart(labels) {
    const el = document.getElementById('chart-sample-base');
    disposeChart('sample-base');
    const chart = echarts.init(el);
    charts['sample-base'] = chart;

    const bases = { A: 0, T: 0, G: 0, C: 0, N: 0 };
    for (const label of labels) {
        if (label.label_key.startsWith('base_')) {
            const base = label.label_key.replace('base_', '');
            if (bases[base] !== undefined) bases[base] = parseInt(label.label_value) || 0;
        }
    }

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'item' },
        series: [{
            type: 'pie',
            radius: ['35%', '65%'],
            data: [
                { value: bases.A, name: 'A', itemStyle: { color: '#ff6b6b' } },
                { value: bases.T, name: 'T', itemStyle: { color: '#feca57' } },
                { value: bases.G, name: 'G', itemStyle: { color: '#00cec9' } },
                { value: bases.C, name: 'C', itemStyle: { color: '#6c5ce7' } },
                { value: bases.N, name: 'N', itemStyle: { color: '#6b7294' } }
            ],
            label: { color: '#9ca3b8' }
        }]
    });
}

function renderSampleCodonChart(sequences) {
    const el = document.getElementById('chart-sample-codon');
    disposeChart('sample-codon');
    const chart = echarts.init(el);
    charts['sample-codon'] = chart;

    if (!sequences.length) {
        chart.setOption({
            backgroundColor: 'transparent',
            title: { text: '暂无密码子数据', left: 'center', top: 'center', textStyle: { color: '#6b7294', fontSize: 14 } }
        });
        return;
    }

    const seq = sequences[0];
    if (!seq.sequence || seq.sequence.length < 3) {
        chart.setOption({
            backgroundColor: 'transparent',
            title: { text: '序列数据不足', left: 'center', top: 'center', textStyle: { color: '#6b7294', fontSize: 14 } }
        });
        return;
    }

    const codonCounts = {};
    for (let i = 0; i + 2 < seq.sequence.length; i += 3) {
        const codon = seq.sequence.substring(i, i + 3).toUpperCase();
        codonCounts[codon] = (codonCounts[codon] || 0) + 1;
    }

    const sorted = Object.entries(codonCounts).sort((a, b) => b[1] - a[1]).slice(0, 20);
    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        xAxis: {
            type: 'category',
            data: sorted.map(([c]) => c),
            axisLabel: { color: '#9ca3b8', fontSize: 10, rotate: 45 },
            axisLine: { lineStyle: { color: '#2e3348' } }
        },
        yAxis: {
            type: 'value',
            axisLabel: { color: '#9ca3b8' },
            splitLine: { lineStyle: { color: '#2e3348' } }
        },
        series: [{
            type: 'bar',
            data: sorted.map(([, v]) => v),
            itemStyle: {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: '#00cec9' },
                    { offset: 1, color: '#6c5ce7' }
                ]),
                borderRadius: [3, 3, 0, 0]
            }
        }],
        grid: { left: 40, right: 20, top: 10, bottom: 60 }
    });
}

async function initVariantPanel() {
    const select = document.getElementById('variant-sample-select');
    select.addEventListener('change', async () => {
        const sampleId = parseInt(select.value);
        if (!sampleId) {
            document.getElementById('variant-charts').hidden = true;
            document.getElementById('variant-gl-container').hidden = true;
            document.getElementById('variant-overview').innerHTML = '<p class="empty-state">请选择一个样本以查看变异图谱</p>';
            return;
        }
        await loadVariants(sampleId);
    });

    const btnToggleGL = document.getElementById('btn-toggle-gl');
    btnToggleGL.addEventListener('click', () => {
        const modes = ['auto', 'gl', 'canvas'];
        const currentIdx = modes.indexOf(renderMode);
        renderMode = modes[(currentIdx + 1) % modes.length];

        const labels = {
            auto: 'WebGL: 自动',
            gl: 'WebGL: 强制',
            canvas: 'WebGL: 关闭'
        };
        btnToggleGL.textContent = labels[renderMode];

        const select = document.getElementById('variant-sample-select');
        const sampleId = parseInt(select.value);
        if (sampleId) {
            loadVariants(sampleId);
        }
    });
}

async function populateVariantSampleSelect() {
    const select = document.getElementById('variant-sample-select');
    const samples = await api.listSamples();
    select.innerHTML = '<option value="">选择样本</option>';
    for (const s of samples) {
        select.innerHTML += `<option value="${s.id}">${escapeHtml(s.name)}</option>`;
    }
}

let variantRenderer = null;
let renderMode = 'auto';

async function loadVariants(sampleId) {
    const variants = await api.getVariants(sampleId);
    const stats = await api.getVariantStats(sampleId);
    const overview = document.getElementById('variant-overview');
    const glContainer = document.getElementById('variant-gl-container');
    const chartsDiv = document.getElementById('variant-charts');

    const useGL = renderMode === 'gl' || (renderMode === 'auto' && variants.length > 10000);

    if (!variants.length) {
        overview.innerHTML = '<p class="empty-state">该样本暂无变异数据</p>';
        glContainer.hidden = true;
        chartsDiv.hidden = true;
        return;
    }

    overview.innerHTML = `
        <div class="stats-grid">
            <div class="stat-card"><div class="stat-value">${stats.total.toLocaleString()}</div><div class="stat-label">总变异数</div></div>
            ${stats.byType.map(t => `<div class="stat-card"><div class="stat-value">${t.count.toLocaleString()}</div><div class="stat-label">${t.type}</div></div>`).join('')}
        </div>
    `;

    if (useGL) {
        glContainer.hidden = false;
        chartsDiv.hidden = true;
        document.getElementById('btn-toggle-gl').textContent = 'WebGL: 开启';

        if (!variantRenderer) {
            variantRenderer = new VariantGLRenderer('chart-variant-gl', 'chart-variant-overview');
        }

        document.getElementById('variant-stats-badge').textContent =
            `${variants.length.toLocaleString()} 个点 · LOD 金字塔已构建`;

        setTimeout(() => {
            variantRenderer.setVariants(sampleId, variants);
        }, 50);
    } else {
        glContainer.hidden = true;
        chartsDiv.hidden = false;
        document.getElementById('btn-toggle-gl').textContent = 'WebGL: 关闭';

        renderVariantDistribution(variants);
        renderVariantTypeChart(stats);
        renderSubstitutionHeatmap(stats);
    }
}

function renderVariantDistribution(variants) {
    const el = document.getElementById('chart-variant-distribution');
    disposeChart('var-dist');
    const chart = echarts.init(el);
    charts['var-dist'] = chart;

    const positions = variants.map(v => parseInt(v.position)).filter(p => !isNaN(p));
    const maxPos = Math.max(...positions);
    const binSize = Math.max(1, Math.ceil(maxPos / 50));
    const bins = [];
    for (let i = 0; i < maxPos; i += binSize) bins.push(0);
    for (const p of positions) {
        const idx = Math.min(Math.floor((p - 1) / binSize), bins.length - 1);
        if (idx >= 0) bins[idx]++;
    }

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        xAxis: {
            type: 'category',
            data: bins.map((_, i) => `${i * binSize + 1}`),
            axisLabel: { color: '#9ca3b8', fontSize: 9 },
            axisLine: { lineStyle: { color: '#2e3348' } }
        },
        yAxis: {
            type: 'value',
            axisLabel: { color: '#9ca3b8' },
            splitLine: { lineStyle: { color: '#2e3348' } }
        },
        series: [{
            type: 'bar',
            data: bins,
            itemStyle: {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: '#ff6b6b' },
                    { offset: 1, color: '#6c5ce7' }
                ]),
                borderRadius: [2, 2, 0, 0]
            }
        }],
        grid: { left: 50, right: 20, top: 10, bottom: 40 }
    });
}

function renderVariantTypeChart(stats) {
    const el = document.getElementById('chart-variant-type');
    disposeChart('var-type');
    const chart = echarts.init(el);
    charts['var-type'] = chart;

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'item' },
        series: [{
            type: 'pie',
            radius: ['35%', '65%'],
            data: stats.byType.map(t => ({
                value: t.count,
                name: t.type,
                itemStyle: { color: t.type === 'SNP' ? '#00cec9' : '#feca57' }
            })),
            label: { color: '#9ca3b8' }
        }]
    });
}

function renderSubstitutionHeatmap(stats) {
    const el = document.getElementById('chart-substitution-heatmap');
    disposeChart('sub-heatmap');
    const chart = echarts.init(el);
    charts['sub-heatmap'] = chart;

    const bases = ['A', 'T', 'G', 'C'];
    const matrix = bases.map(() => bases.map(() => 0));
    for (const item of stats.byBase) {
        const ri = bases.indexOf(item.ref_base);
        const ci = bases.indexOf(item.alt_base);
        if (ri >= 0 && ci >= 0) matrix[ri][ci] = item.count;
    }

    const data = [];
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
            data.push([j, i, matrix[i][j]]);
        }
    }

    chart.setOption({
        backgroundColor: 'transparent',
        tooltip: {
            formatter: (p) => `${bases[p.data[1]]} → ${bases[p.data[0]]}: ${p.data[2]}`
        },
        xAxis: {
            type: 'category',
            data: bases,
            axisLabel: { color: '#9ca3b8' },
            axisLine: { lineStyle: { color: '#2e3348' } }
        },
        yAxis: {
            type: 'category',
            data: bases,
            axisLabel: { color: '#9ca3b8' },
            axisLine: { lineStyle: { color: '#2e3348' } }
        },
        visualMap: {
            min: 0,
            max: Math.max(1, ...data.map(d => d[2])),
            calculable: true,
            orient: 'vertical',
            right: 0,
            top: 'center',
            inRange: { color: ['#21243a', '#6c5ce7', '#ff6b6b'] },
            textStyle: { color: '#9ca3b8' }
        },
        series: [{
            type: 'heatmap',
            data: data,
            label: {
                show: true,
                color: '#e8eaf0',
                fontSize: 14,
                fontWeight: 'bold'
            },
            emphasis: {
                itemStyle: { shadowBlur: 10, shadowColor: 'rgba(0,0,0,0.5)' }
            }
        }],
        grid: { left: 50, right: 80, top: 10, bottom: 40 }
    });
}

function initToolsPanel() {
    document.getElementById('btn-rc').addEventListener('click', async () => {
        const input = document.getElementById('tool-rc-input').value.trim();
        if (!input) return;
        const result = await api.reverseComplement(input);
        const resultDiv = document.getElementById('rc-result');
        resultDiv.hidden = false;
        resultDiv.textContent = result;
    });

    document.getElementById('btn-cmp').addEventListener('click', async () => {
        const ref = document.getElementById('tool-cmp-ref').value.trim();
        const alt = document.getElementById('tool-cmp-alt').value.trim();
        if (!ref || !alt) return;
        const variants = await api.compareSequences(ref, alt);
        const resultDiv = document.getElementById('cmp-result');
        resultDiv.hidden = false;
        if (!variants.length) {
            resultDiv.textContent = '两条序列完全相同';
        } else {
            resultDiv.innerHTML = `发现 ${variants.length} 处变异:\n` +
                variants.map(v => `位置 ${v.position}: ${v.ref} → ${v.alt} (${v.filter})`).join('\n');
            resultDiv.style.whiteSpace = 'pre-wrap';
        }
    });
}

function disposeChart(key) {
    if (charts[key]) {
        charts[key].dispose();
        delete charts[key];
    }
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

window.addEventListener('resize', () => {
    Object.values(charts).forEach(c => c.resize());
});

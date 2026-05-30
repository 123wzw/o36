class VariantLODController {
    constructor() {
        this.MAX_POINTS_PER_LEVEL = 20000;
        this.MIN_BIN_SIZE = 1;
        this.levels = [];
        this.rawData = [];
    }

    buildPyramid(variants) {
        const startTime = performance.now();

        this.rawData = variants
            .map(v => ({
                position: parseInt(v.position) || 0,
                ref: v.ref_base || '',
                alt: v.alt_base || '',
                quality: v.quality || '.',
                filter: v.filter || 'PASS',
                type: (v.ref_base && v.ref_base.length > 1) || (v.alt_base && v.alt_base.length > 1) ? 'INDEL' : 'SNP'
            }))
            .filter(v => v.position > 0)
            .sort((a, b) => a.position - b.position);

        this.maxPosition = this.rawData.length > 0
            ? Math.max(...this.rawData.map(v => v.position))
            : 1;

        this.levels = [];
        this._buildLevel(this.rawData, 0);

        console.log(`[LOD] Pyramid built in ${(performance.now() - startTime).toFixed(2)}ms, ${this.levels.length} levels, ${this.rawData.length} raw points`);
    }

    _buildLevel(data, levelIndex) {
        if (data.length <= this.MAX_POINTS_PER_LEVEL || data.length < 2) {
            this.levels.push({
                level: levelIndex,
                data: data,
                binSize: 1
            });
            return;
        }

        const binSize = Math.ceil(data.length / this.MAX_POINTS_PER_LEVEL);
        const binnedData = [];

        for (let i = 0; i < data.length; i += binSize) {
            const bin = data.slice(i, i + binSize);
            const snpCount = bin.filter(v => v.type === 'SNP').length;
            const indelCount = bin.filter(v => v.type === 'INDEL').length;

            binnedData.push({
                position: bin[Math.floor(bin.length / 2)].position,
                positionStart: bin[0].position,
                positionEnd: bin[bin.length - 1].position,
                count: bin.length,
                snpCount,
                indelCount,
                isAggregated: true,
                binSize
            });
        }

        this.levels.push({
            level: levelIndex,
            data: binnedData,
            binSize
        });

        if (binnedData.length > this.MAX_POINTS_PER_LEVEL) {
            this._buildLevel(binnedData, levelIndex + 1);
        }
    }

    getDataForZoom(zoomLevel, viewStart, viewEnd) {
        const targetLevel = Math.min(
            Math.floor(zoomLevel),
            this.levels.length - 1
        );

        const levelIdx = Math.max(0, this.levels.length - 1 - targetLevel);
        const level = this.levels[levelIdx];
        if (!level) return [];

        const start = Math.max(0, viewStart);
        const end = Math.min(this.maxPosition, viewEnd);

        return level.data.filter(v => {
            const pos = v.position;
            return pos >= start && pos <= end;
        });
    }

    getMaxPosition() {
        return this.maxPosition;
    }

    getRawDataCount() {
        return this.rawData.length;
    }

    getStats() {
        const snpCount = this.rawData.filter(v => v.type === 'SNP').length;
        const indelCount = this.rawData.filter(v => v.type === 'INDEL').length;
        return { snpCount, indelCount, total: this.rawData.length };
    }
}

class VariantGLRenderer {
    constructor(containerId, overviewId) {
        this.container = document.getElementById(containerId);
        this.overviewContainer = document.getElementById(overviewId);
        this.lod = new VariantLODController();
        this.echarts = null;
        this.overviewChart = null;
        this.zoomLevel = 0;
        this.viewStart = 0;
        this.viewEnd = 1;
        this.currentSampleId = null;
        this.lastRenderTime = 0;
        this.debounceTimer = null;
        this.visiblePoints = 0;

        this._initCharts();
        this._bindEvents();
    }

    _initCharts() {
        if (!this.container) return;

        this.echarts = echarts.init(this.container, null, {
            renderer: 'canvas',
            useDirtyRect: true
        });

        this.echarts.on('dataZoom', (params) => {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = setTimeout(() => this._onDataZoom(params), 30);
        });

        if (this.overviewContainer) {
            this.overviewChart = echarts.init(this.overviewContainer, null, {
                renderer: 'canvas',
                useDirtyRect: true
            });
            this.overviewChart.on('click', (params) => this._onOverviewClick(params));
        }
    }

    _bindEvents() {
        let resizeTimer = null;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                this.echarts && this.echarts.resize();
                this.overviewChart && this.overviewChart.resize();
            }, 100);
        });
    }

    setVariants(sampleId, variants) {
        this.currentSampleId = sampleId;
        this.lod.buildPyramid(variants);

        this.maxPosition = this.lod.getMaxPosition();
        this.viewStart = 0;
        this.viewEnd = this.maxPosition;
        this.zoomLevel = 0;

        this._renderOverview();
        this._renderDetail();
    }

    _renderOverview() {
        if (!this.overviewChart) return;

        const rawData = this.lod.rawData;
        const binCount = 200;
        const binSize = Math.max(1, Math.ceil(this.maxPosition / binCount));
        const bins = new Array(binCount).fill(0);
        const xData = new Array(binCount);

        for (let i = 0; i < binCount; i++) {
            xData[i] = i * binSize;
        }

        for (const v of rawData) {
            const idx = Math.min(Math.floor(v.position / binSize), binCount - 1);
            if (idx >= 0) bins[idx]++;
        }

        this.overviewChart.setOption({
            backgroundColor: 'transparent',
            animation: false,
            tooltip: {
                trigger: 'axis',
                showDelay: 100,
                hideDelay: 50,
                formatter: (params) => {
                    const idx = params[0].dataIndex;
                    const start = idx * binSize;
                    const end = (idx + 1) * binSize;
                    return `位置: ${start.toLocaleString()} - ${end.toLocaleString()}<br/>变异数: ${params[0].value}`;
                }
            },
            xAxis: { type: 'category', data: xData, show: false },
            yAxis: { type: 'value', show: false },
            grid: { left: 0, right: 0, top: 5, bottom: 5 },
            series: [{
                type: 'bar',
                data: bins,
                barWidth: '80%',
                itemStyle: {
                    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                        { offset: 0, color: '#ff6b6b' },
                        { offset: 1, color: '#6c5ce7' }
                    ]),
                    opacity: 0.65
                }
            }]
        }, true);
    }

    _renderDetail() {
        if (!this.echarts) return;

        const startTime = performance.now();

        const viewData = this.lod.getDataForZoom(this.zoomLevel, this.viewStart, this.viewEnd);
        this.visiblePoints = viewData.length;
        const series = this._buildScatterSeries(viewData);

        const viewWidth = this.viewEnd - this.viewStart;
        const option = {
            backgroundColor: 'transparent',
            animation: false,
            hoverLayerThreshold: 1000,
            useUTC: true,
            tooltip: {
                trigger: 'item',
                showDelay: viewData.length > 10000 ? 200 : 50,
                hideDelay: 100,
                enterable: false,
                textStyle: { fontSize: 11 },
                formatter: (params) => this._formatTooltip(params.data)
            },
            xAxis: {
                type: 'value',
                min: this.viewStart,
                max: this.viewEnd,
                name: '基因组位置 (bp)',
                nameLocation: 'middle',
                nameGap: 30,
                nameTextStyle: { color: '#9ca3b8', fontSize: 12 },
                axisLabel: {
                    color: '#9ca3b8',
                    fontSize: 10,
                    formatter: (value) => this._formatPosition(value)
                },
                axisLine: { lineStyle: { color: '#2e3348' } },
                splitLine: { lineStyle: { color: '#2e3348', opacity: 0.2 } },
                minorSplitLine: { show: false },
                minorTick: { show: false }
            },
            yAxis: {
                type: 'value',
                min: -0.7,
                max: 1.2,
                show: true,
                axisLabel: { show: false },
                axisLine: { show: false },
                axisTick: { show: false },
                splitLine: {
                    show: true,
                    lineStyle: { color: '#2e3348', opacity: 0.15, type: 'dashed' }
                }
            },
            grid: { left: 50, right: 30, top: 35, bottom: 60 },
            legend: {
                show: true,
                top: 8,
                right: 15,
                textStyle: { color: '#9ca3b8', fontSize: 11 },
                itemWidth: 10,
                itemHeight: 10
            },
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: 0,
                    start: 0,
                    end: 100,
                    zoomOnMouseWheel: true,
                    moveOnMouseMove: true,
                    moveOnMouseWheel: false,
                    preventDefaultMouseMove: true,
                    throttle: 30
                },
                {
                    type: 'slider',
                    xAxisIndex: 0,
                    start: 0,
                    end: 100,
                    height: 22,
                    bottom: 5,
                    borderColor: '#2e3348',
                    fillerColor: 'rgba(108, 92, 231, 0.25)',
                    handleStyle: {
                        color: '#6c5ce7',
                        borderColor: '#7f70f0',
                        borderWidth: 1
                    },
                    textStyle: { color: '#9ca3b8', fontSize: 10 },
                    brushSelect: false,
                    showDetail: false,
                    showDataShadow: false
                }
            ],
            series: series
        };

        this.echarts.setOption(option, {
            notMerge: true,
            lazyUpdate: true,
            silent: viewData.length > 50000
        });

        this.lastRenderTime = performance.now() - startTime;
        console.log(`[VariantGL] Rendered ${viewData.length} points in ${this.lastRenderTime.toFixed(2)}ms, zoom: ${this.zoomLevel.toFixed(2)}`);
    }

    _buildScatterSeries(data) {
        if (data.length === 0) return [];

        const snpData = [];
        const indelData = [];
        const aggData = [];

        for (let i = 0, len = data.length; i < len; i++) {
            const v = data[i];
            if (v.isAggregated) {
                aggData.push([
                    (v.positionStart + v.positionEnd) / 2,
                    0,
                    v
                ]);
            } else if (v.type === 'SNP') {
                snpData.push([v.position, this._jitterY(0, i), v]);
            } else {
                indelData.push([v.position, this._jitterY(0.5, i), v]);
            }
        }

        const series = [];
        const totalPoints = snpData.length + indelData.length + aggData.length;
        const useLargeMode = totalPoints > 5000;
        const symbolScale = useLargeMode ? 0.6 : 1;

        if (aggData.length > 0) {
            series.push({
                type: 'scatter',
                name: '聚合区域',
                data: aggData,
                symbolSize: (d) => {
                    const count = d[2].count || 1;
                    return Math.min(40, Math.max(10, Math.sqrt(count) * 4));
                },
                itemStyle: {
                    color: '#feca57',
                    opacity: 0.75,
                    shadowBlur: useLargeMode ? 0 : 4,
                    shadowColor: 'rgba(254, 202, 87, 0.5)'
                },
                encode: { x: 0, y: 1 },
                large: useLargeMode,
                largeThreshold: 2000,
                progressive: 1000,
                progressiveThreshold: 3000,
                progressiveChunkMode: 'mod'
            });
        }

        if (snpData.length > 0) {
            series.push({
                type: 'scatter',
                name: 'SNP',
                data: snpData,
                symbolSize: (useLargeMode ? 3 : 5) * symbolScale,
                itemStyle: {
                    color: '#00cec9',
                    opacity: useLargeMode ? 0.35 : 0.7,
                    shadowBlur: 0
                },
                encode: { x: 0, y: 1 },
                large: snpData.length > 2000,
                largeThreshold: 2000,
                progressive: 2000,
                progressiveThreshold: 5000,
                progressiveChunkMode: 'mod'
            });
        }

        if (indelData.length > 0) {
            series.push({
                type: 'scatter',
                name: 'INDEL',
                data: indelData,
                symbolSize: (useLargeMode ? 4 : 7) * symbolScale,
                itemStyle: {
                    color: '#ff6b6b',
                    opacity: useLargeMode ? 0.45 : 0.8,
                    shadowBlur: 0
                },
                encode: { x: 0, y: 1 },
                large: indelData.length > 2000,
                largeThreshold: 2000,
                progressive: 2000,
                progressiveThreshold: 5000,
                progressiveChunkMode: 'mod'
            });
        }

        return series;
    }

    _jitterY(baseY, seed) {
        const hash = ((seed * 9301 + 49297) % 233280) / 233280;
        return baseY + (hash - 0.5) * 0.35;
    }

    _formatTooltip(data) {
        if (!data || !data[2]) return '';
        const v = data[2];

        if (v.isAggregated) {
            return [
                `<strong>聚合区域</strong>`,
                `范围: ${v.positionStart.toLocaleString()} - ${v.positionEnd.toLocaleString()}`,
                `总变异数: <strong>${v.count}</strong>`,
                `SNP: ${v.snpCount}`,
                `INDEL: ${v.indelCount}`,
                `bin大小: ${v.binSize}`
            ].join('<br/>');
        }

        return [
            `<strong>${v.type}</strong>`,
            `位置: ${v.position.toLocaleString()}`,
            `${v.ref} → <strong>${v.alt}</strong>`,
            `质量: ${v.quality}`,
            `过滤: ${v.filter}`
        ].join('<br/>');
    }

    _formatPosition(pos) {
        if (pos >= 1000000) {
            return (pos / 1000000).toFixed(2) + ' Mb';
        } else if (pos >= 1000) {
            return (pos / 1000).toFixed(1) + ' Kb';
        }
        return Math.round(pos).toLocaleString();
    }

    _onDataZoom(params) {
        if (!params.batch || !params.batch[0]) return;

        const zoomInfo = params.batch[0];
        const range = this.maxPosition;
        const newStart = (zoomInfo.start / 100) * range;
        const newEnd = (zoomInfo.end / 100) * range;

        const viewWidth = newEnd - newStart;
        const baseWidth = this.maxPosition;
        this.zoomLevel = Math.max(0, Math.log2(baseWidth / Math.max(1, viewWidth)));

        this.viewStart = newStart;
        this.viewEnd = newEnd;

        this._renderDetail();
    }

    _onOverviewClick(params) {
        if (!params.data) return;

        const clickedPosition = params.name;
        const range = this.maxPosition * 0.1;
        const newStart = Math.max(0, clickedPosition - range / 2);
        const newEnd = Math.min(this.maxPosition, clickedPosition + range / 2);

        this.viewStart = newStart;
        this.viewEnd = newEnd;

        this.echarts.dispatchAction({
            type: 'dataZoom',
            start: (newStart / this.maxPosition) * 100,
            end: (newEnd / this.maxPosition) * 100
        });
    }

    dispose() {
        clearTimeout(this.debounceTimer);
        this.echarts && this.echarts.dispose();
        this.overviewChart && this.overviewChart.dispose();
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { VariantLODController, VariantGLRenderer };
}

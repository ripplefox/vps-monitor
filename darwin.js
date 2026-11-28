const http = require('http');
const https = require('https'); // 👇 新增：引入 https 模块
const path = require('path');
const fs = require('fs');
const os = require('os');
const execSync = require('child_process').execSync;

// === 1. 动态读取本地 JSON 配置文件 ===
let config = {};
try {
    const configPath = path.join(__dirname, 'config.json');
    const configData = fs.readFileSync(configPath, 'utf8');
    config = JSON.parse(configData);
} catch (err) {
    console.error('❌ 无法读取配置文件 config.json，请确保文件存在且格式正确。错误原因:', err.message);
    process.exit(1);
}

// 映射配置变量（适配反代域名的参数结构）
const SERVER_HOST = config.SERVER_HOST || 'localhost';
const SERVER_PORT = config.SERVER_PORT || 3000;
const SERVER_PATH = config.SERVER_PATH || '/api/report'; // 支持配置 /vps/api/report
const USE_HTTPS = config.USE_HTTPS || false;            // 开启 HTTPS 协议开关
const SECRET_KEY = config.SECRET_KEY;
const VPS_ID = config.VPS_ID || 'Unknown-VPS';
const REPORT_INTERVAL = config.REPORT_INTERVAL || 5000;
const MONITOR_DIR_PATH = config.MONITOR_DIR_PATH || '';
const MONITOR_DIR_MAX_SIZE = config.MONITOR_DIR_MAX_SIZE || '';

// CPU 核心数取自 Node 内置信息，无需额外采集命令，开销可忽略
const CPU_CORES = os.cpus().length || null;

// 选择网络请求模块
const httpClient = USE_HTTPS ? https : http;

// === 2. 辅助核心函数 ===

// 将大小配置字符串转为 KB
function parseSizeToKB(sizeStr) {
    if (!sizeStr) return 0;
    const match = sizeStr.toUpperCase().match(/^(\d+(?:\.\d+)?)\s*([GM])$/);
    if (!match) return 0;
    const num = parseFloat(match);
    const unit = match[2];
    if (unit === 'G') return num * 1024 * 1024;
    if (unit === 'M') return num * 1024;
    return 0;
}

// 获取指定特定目录的占用百分比
function getCustomDirUsage() {
    if (!MONITOR_DIR_PATH || !MONITOR_DIR_MAX_SIZE) return null;
    try {
        const output = execSync(`du -sk "${MONITOR_DIR_PATH}" 2>/dev/null | awk '{print $1}'`).toString().trim();
        const currentKB = parseInt(output, 10) || 0;
        
        const maxKB = parseSizeToKB(MONITOR_DIR_MAX_SIZE);
        if (maxKB === 0) return null;

        const percentage = Math.round((currentKB / maxKB) * 100);
        return {
            path: MONITOR_DIR_PATH,
            max: MONITOR_DIR_MAX_SIZE,
            pct: percentage > 100 ? 100 : percentage
        };
    } catch (e) {
        return { path: MONITOR_DIR_PATH, max: MONITOR_DIR_MAX_SIZE, error: true };
    }
}

// 计算真实的 macOS CPU 使用率（基于 os.cpus() 的 tick 差值）
let lastCpuTick = null;
function getCpuUsage() {
    try {
        const cpus = os.cpus();
        let idle = 0;
        let total = 0;
        for (const cpu of cpus) {
            for (const t of Object.values(cpu.times)) total += t;
            idle += cpu.times.idle;
        }

        if (!lastCpuTick) {
            lastCpuTick = { idle, total };
            return 0;
        }

        const deltaIdle = idle - lastCpuTick.idle;
        const deltaTotal = total - lastCpuTick.total;
        lastCpuTick = { idle, total };

        if (deltaTotal <= 0) return 0;
        return Math.round((1 - deltaIdle / deltaTotal) * 100);
    } catch (e) {
        return 0;
    }
}

// 计算内存使用率：优先用 vm_stat 的 free + inactive + speculative 作为可用内存
function getMemInfo() {
    try {
        const totalBytes = os.totalmem();
        if (!totalBytes) return null;

        let availableBytes = null;
        try {
            const out = execSync('vm_stat', { timeout: 3000 }).toString();
            const pageSize = parseInt((out.match(/page size of (\d+) bytes/) || [])[1], 10);
            const pages = (key) => {
                const match = out.match(new RegExp(key + ':\\s+(\\d+)'));
                return match ? parseInt(match[1], 10) : 0;
            };
            if (pageSize > 0) {
                availableBytes = (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative')) * pageSize;
            }
        } catch (e) {
            availableBytes = null;
        }
        if (availableBytes === null || !isFinite(availableBytes)) availableBytes = os.freemem();

        const pct = Math.round(((totalBytes - availableBytes) / totalBytes) * 100);
        return {
            pct: Math.max(0, Math.min(100, pct)),
            totalBytes
        };
    } catch (e) {
        return null;
    }
}

// 获取系统磁盘整体使用率，并从同一条 df 输出中解析总容量
function getDiskInfo() {
    try {
        // macOS 的 / 是只读系统卷，用户数据都在 /System/Volumes/Data，优先统计后者
        let output = '';
        try {
            output = execSync("df -k /System/Volumes/Data 2>/dev/null | tail -1", { timeout: 5000 }).toString().trim();
        } catch (e) {
            output = '';
        }
        let parts = output.split(/\s+/);
        if (parts.length < 4) {
            output = execSync("df -k / | tail -1", { timeout: 5000 }).toString().trim();
            parts = output.split(/\s+/);
        }
        const totalKB = parseInt(parts[1], 10);
        const usedKB = parseInt(parts[2], 10);
        if (!isFinite(totalKB) || totalKB <= 0 || !isFinite(usedKB)) return null;

        const pct = Math.round((usedKB / totalKB) * 100);
        return {
            pct: Math.max(0, Math.min(100, pct)),
            totalBytes: totalKB * 1024
        };
    } catch (e) { 
        return null; 
    }
}

// 获取系统在线运行时间
function getUptime() {
    try {
        const uptimeSec = os.uptime();
        const d = Math.floor(uptimeSec / (3600 * 24));
        const h = Math.floor((uptimeSec % (3600 * 24)) / 3600);
        const m = Math.floor((uptimeSec % 3600) / 60);
        return `${d}天 ${h}时 ${m}分`;
    } catch (e) { 
        return '未知'; 
    }
}

// === 3. 数据定时上报核心逻辑 ===
function doReport() {
    const memInfo = getMemInfo();
    const diskInfo = getDiskInfo();

    const payload = JSON.stringify({
        secret: SECRET_KEY,
        id: VPS_ID,
        cpu: getCpuUsage(),
        cpuCores: CPU_CORES,
        mem: memInfo ? memInfo.pct : 0,
        memTotal: memInfo ? memInfo.totalBytes : null,
        disk: diskInfo ? diskInfo.pct : 0,
        diskTotal: diskInfo ? diskInfo.totalBytes : null,
        uptime: getUptime(),
        customDir: getCustomDirUsage()
    });

    // 动态适配反代环境的 options
    const options = {
        hostname: SERVER_HOST,
        port: SERVER_PORT,
        path: SERVER_PATH, // 此时将请求发送至 /vps/api/report
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
        }
    };

    // 使用动态选择的 httpClient (http 或 https) 发送
    const req = httpClient.request(options, (res) => {
        res.on('data', () => {}); 
    });
    
    req.on('error', (err) => {
        console.error(`[${VPS_ID}] 上报失败，无法连接到 ${SERVER_HOST}: ${err.message}`);
    });
    
    req.write(payload);
    req.end();
}

// 初始化 CPU 采样基准线
getCpuUsage(); 

// 启动循环轮询任务
console.log(`[${VPS_ID}] 成功加载反代配置。Agent已启动，正在上报至 ${USE_HTTPS ? 'https' : 'http'}://${SERVER_HOST}:${SERVER_PORT}${SERVER_PATH} ...`);
setInterval(doReport, REPORT_INTERVAL);

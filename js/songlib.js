// ============================================================
// 曲库与难度评级模块（SongLib）
// 模块职责：提供内置曲目清单查询、曲谱文本读取与建议难度评级。
// 技术约束：纯前端 ES Module，零依赖、零构建、零 npm、零 Node、无 Three.js。
// 暴露面：内部变量一律不挂全局对象，对外仅暴露全局对象上的 SongLib 一个入口。
// 存储约束：本模块不读写本地存储，前缀约定统一由项目其他模块承担。
// 模块导出：不提供模块导出语法，加载即完成对外装配。
// 交付边界：曲谱文件由另一任务独立交付，本模块只负责按路径读取。
// ============================================================

// 内置曲目元数据：恰好 42 项，字段与取值固定，顺序与真谱源元数据一致（song-01 ~ song-42）
const SONGS = Object.freeze([
  Object.freeze({ id: 'song-01-twinkle', name: '小星星', difficulty: 1, bpm: 96, timeSig: '4/4' }),
  Object.freeze({ id: 'song-02-ode-to-joy', name: '欢乐颂', difficulty: 1, bpm: 108, timeSig: '4/4' }),
  Object.freeze({ id: 'song-03-canon', name: '卡农（主题与变奏）', difficulty: 2, bpm: 64, timeSig: '4/4' }),
  Object.freeze({ id: 'song-04-birthday', name: '生日快乐', difficulty: 1, bpm: 90, timeSig: '3/4' }),
  Object.freeze({ id: 'song-05-songbie', name: '送别', difficulty: 2, bpm: 84, timeSig: '4/4' }),
  Object.freeze({ id: 'song-06-elise', name: '致爱丽丝', difficulty: 3, bpm: 66, timeSig: '3/8' }),
  Object.freeze({ id: 'song-07-twotigers', name: '两只老虎', difficulty: 1, bpm: 100, timeSig: '4/4' }),
  Object.freeze({ id: 'song-08-bee', name: '小蜜蜂', difficulty: 1, bpm: 108, timeSig: '4/4' }),
  Object.freeze({ id: 'song-09-silentnight', name: '平安夜', difficulty: 2, bpm: 72, timeSig: '3/4' }),
  Object.freeze({ id: 'song-10-lagrima', name: '泪滴（雨滴）', difficulty: 3, bpm: 76, timeSig: '3/4' }),
  Object.freeze({ id: 'song-11-lapaloma', name: '鸽子', difficulty: 2, bpm: 104, timeSig: '2/4' }),
  Object.freeze({ id: 'song-12-romance', name: '爱的罗曼史', difficulty: 3, bpm: 84, timeSig: '3/4' }),
  Object.freeze({ id: 'song-13-greensleeves', name: '绿袖子', difficulty: 2, bpm: 100, timeSig: '3/4' }),
  Object.freeze({ id: 'song-14-minuetg', name: 'G大调小步舞曲', difficulty: 2, bpm: 108, timeSig: '3/4' }),
  Object.freeze({ id: 'song-15-lullaby', name: '摇篮曲', difficulty: 2, bpm: 72, timeSig: '3/4' }),
  Object.freeze({ id: 'song-16-jinglebells', name: '铃儿响叮当', difficulty: 1, bpm: 104, timeSig: '4/4' }),
  Object.freeze({ id: 'song-17-auldlangsyne', name: '友谊地久天长', difficulty: 2, bpm: 88, timeSig: '4/4' }),
  Object.freeze({ id: 'song-18-marylamb', name: '玛丽有只小羊羔', difficulty: 1, bpm: 96, timeSig: '4/4' }),
  Object.freeze({ id: 'song-19-amazinggrace', name: '奇异恩典', difficulty: 2, bpm: 72, timeSig: '3/4' }),
  Object.freeze({ id: 'song-20-sakura', name: '樱花', difficulty: 2, bpm: 76, timeSig: '4/4' }),
  Object.freeze({ id: 'song-21-rowyourboat', name: '划船歌', difficulty: 1, bpm: 96, timeSig: '4/4' }),
  Object.freeze({ id: 'song-22-molihua', name: '茉莉花', difficulty: 2, bpm: 76, timeSig: '4/4' }),
  Object.freeze({ id: 'song-23-londonbridge', name: '伦敦桥要塌了', difficulty: 1, bpm: 104, timeSig: '4/4' }),
  Object.freeze({ id: 'song-24-homeontherange', name: '牧场上的家', difficulty: 2, bpm: 92, timeSig: '3/4' }),
  Object.freeze({ id: 'song-25-yankeedoodle', name: '扬基歌', difficulty: 1, bpm: 116, timeSig: '2/4' }),
  Object.freeze({ id: 'song-26-ohsusanna', name: '哦，苏珊娜', difficulty: 2, bpm: 108, timeSig: '2/4' }),
  Object.freeze({ id: 'song-27-longlongago', name: '多年以前', difficulty: 1, bpm: 96, timeSig: '2/4' }),
  Object.freeze({ id: 'song-28-scarboroughfair', name: '斯卡布罗集市', difficulty: 2, bpm: 104, timeSig: '6/8' }),
  Object.freeze({ id: 'song-29-redrivervalley', name: '红河谷', difficulty: 2, bpm: 100, timeSig: '4/4' }),
  Object.freeze({ id: 'song-30-morninghasbroken', name: '晨光破晓', difficulty: 3, bpm: 88, timeSig: '3/4' }),
  Object.freeze({ id: 'song-31-arirang', name: '阿里郎', difficulty: 2, bpm: 92, timeSig: '3/4' }),
  Object.freeze({ id: 'song-32-happynewyear', name: '新年好', difficulty: 1, bpm: 108, timeSig: '3/4' }),
  Object.freeze({ id: 'song-33-camptownraces', name: '坎普敦赛马', difficulty: 1, bpm: 120, timeSig: '2/4' }),
  Object.freeze({ id: 'song-34-auralee', name: '温柔地爱我', difficulty: 1, bpm: 72, timeSig: '4/4' }),
  Object.freeze({ id: 'song-35-mybonnie', name: '我的邦妮在海边', difficulty: 2, bpm: 120, timeSig: '3/4' }),
  Object.freeze({ id: 'song-36-deckthehalls', name: '装饰大厅', difficulty: 2, bpm: 132, timeSig: '4/4' }),
  Object.freeze({ id: 'song-37-ocomeallye', name: '齐来崇拜', difficulty: 2, bpm: 104, timeSig: '4/4' }),
  Object.freeze({ id: 'song-38-clementine', name: '克莱门汀', difficulty: 1, bpm: 108, timeSig: '3/4' }),
  Object.freeze({ id: 'song-39-ashgrove', name: '梣树荫', difficulty: 2, bpm: 116, timeSig: '3/4' }),
  Object.freeze({ id: 'song-40-wewishyou', name: '我们祝你圣诞快乐', difficulty: 1, bpm: 156, timeSig: '3/4' }),
  Object.freeze({ id: 'song-41-goodking', name: '好国王温塞斯拉斯', difficulty: 1, bpm: 120, timeSig: '4/4' }),
  Object.freeze({ id: 'song-42-awayinmanger', name: '马槽歌', difficulty: 1, bpm: 108, timeSig: '3/4' })
]);

// 合法曲目标识白名单（只读集合，避免每次调用重复遍历元数据）
const SONG_IDS = new Set(SONGS.map((song) => song.id));

// 兜底演示曲谱：全模块唯一定义，固定 6 行单音谱（自低音 E 弦空弦起的上行音阶）
const DEMO_TAB = [
  'e|--0--|--1--|--3--|--1--|',
  'B|--0--|--1--|--3--|--1--|',
  'G|--0--|--2--|--4--|--2--|',
  'D|--0--|--3--|--5--|--3--|',
  'A|--0--|--3--|--5--|--3--|',
  'E|--0--|--1--|--3--|--1--|'
].join('\n');

// 告警主文案（模块私有常量，禁止在异常分支内重复手写句子）
const WARN_LOAD_FAILED = '曲谱加载失败，使用演示兜底谱，非真实曲目谱面';
const WARN_INVALID_ID = '曲目标识不存在或非法';

// 曲谱目录基准：相对页面（index.html 在工程根）解析，与验收页所在目录无关
const TAB_DIR = 'data/songs/';

// 弦行首字符集合（六根弦的常见书写标识）
const STRING_HEADS = new Set(['e', 'E', 'B', 'b', 'G', 'g', 'D', 'd', 'A', 'a']);

// 统一告警出口：固定使用 console.warn，主文案在前，原因作为第二参数单独输出
function warn(message, detail) {
  if (detail === undefined) {
    console.warn('[SongLib] ' + message);
    return;
  }
  console.warn('[SongLib] ' + message, detail);
}

// 兜底曲谱的唯一出口：全模块对兜底文本的引用集中在此
function fallbackTab() {
  return DEMO_TAB;
}

// 依据曲目标识取元数据中的速度值，仅用于成功路径的建议难度输出
function songBpmOf(songId) {
  const song = SONGS.find((item) => item.id === songId);
  return song ? song.bpm : undefined;
}

// 建议难度评级：仅依据曲谱文本与速度值，纯函数，结果可复现
// 返回值为 1、2、3 中的最高档位，仅作校验建议，不回写元数据里的 difficulty
function rateTab(tabText, bpm) {
  if (typeof tabText !== 'string' || tabText.trim() === '') {
    return 1;
  }

  let maxFret = -1;
  let noteCount = 0;
  let hasStringLine = false;

  for (const rawLine of tabText.split(/\r?\n/)) {
    const line = rawLine.trimStart();
    if (line.length < 2 || !STRING_HEADS.has(line[0])) {
      continue;
    }
    // 弦行标识后首个非空字符必须为竖线，否则不计入解析
    const rest = line.slice(1).trimStart();
    if (!rest.startsWith('|')) {
      continue;
    }
    hasStringLine = true;

    // 按连续数字串提取品位，禁止逐字符拆分
    const tokens = rest.match(/\d+/g);
    if (!tokens) {
      continue;
    }
    for (const token of tokens) {
      if (token.length > 2) {
        continue;
      }
      const fret = Number(token);
      if (!Number.isInteger(fret) || fret > 24) {
        continue;
      }
      noteCount += 1;
      if (fret > maxFret) {
        maxFret = fret;
      }
    }
  }

  if (!hasStringLine) {
    return 1;
  }

  // 速度维度：bpm 缺失、非数值、非正数一律按最低档
  let speedLevel = 1;
  if (typeof bpm === 'number' && Number.isFinite(bpm) && bpm > 0) {
    if (bpm > 110) {
      speedLevel = 3;
    } else if (bpm > 80) {
      speedLevel = 2;
    }
  }

  // 品位维度：无音符时最高品为 -1，按最低档处理
  let fretLevel = 1;
  if (maxFret >= 10) {
    fretLevel = 3;
  } else if (maxFret >= 6) {
    fretLevel = 2;
  }

  // 音符数维度
  let countLevel = 1;
  if (noteCount > 80) {
    countLevel = 3;
  } else if (noteCount > 40) {
    countLevel = 2;
  }

  return Math.max(speedLevel, fretLevel, countLevel);
}

// 按曲目标识读取曲谱文件：六个分支全部 resolve 字符串，永不 reject
async function fetchTab(songId) {
  const tabUrl = new URL(TAB_DIR + encodeURIComponent(songId) + '.txt', document.baseURI).href;

  let response;
  try {
    // 分支 B2：网络异常（服务器不可用、协议被拦截等）
    response = await fetch(tabUrl, { cache: 'no-store' });
  } catch (error) {
    warn(WARN_LOAD_FAILED, error);
    return fallbackTab();
  }

  if (!response.ok) {
    // 分支 B3：HTTP 失败（如 404）
    warn(WARN_LOAD_FAILED, '（HTTP ' + response.status + ' ' + response.statusText + '）');
    return fallbackTab();
  }

  let text;
  try {
    // 分支 B4：读取文本异常
    text = await response.text();
  } catch (error) {
    warn(WARN_LOAD_FAILED, error);
    return fallbackTab();
  }

  if (typeof text !== 'string' || text.trim().length === 0) {
    // 分支 B5：文件内容为空
    warn(WARN_LOAD_FAILED, '（曲谱文件内容为空）');
    return fallbackTab();
  }

  // 分支 B6：读取成功，返回文件原文，不裁剪、不改换行
  console.debug('[SongLib] 曲谱读取成功，建议难度：' + rateTab(text, songBpmOf(songId)));
  return text;
}

// 对外接口：返回曲目清单的深拷贝，调用方修改返回值不影响内部数据
function list() {
  return SONGS.map((song) => ({
    id: song.id,
    name: song.name,
    difficulty: song.difficulty,
    bpm: song.bpm,
    timeSig: song.timeSig
  }));
}

// 对外接口：读取曲谱文本
// 返回值恒为 Promise<string>，永不 reject；resolve 值为空串、文件原文或兜底谱之一
async function getTab(songId) {
  try {
    // 分支 B1：非字符串、空串或不在白名单，均按非法标识处理，不发起网络请求
    if (typeof songId !== 'string' || songId.length === 0 || !SONG_IDS.has(songId)) {
      warn(WARN_INVALID_ID, songId);
      return '';
    }
    return await fetchTab(songId);
  } catch (error) {
    warn(WARN_LOAD_FAILED, error);
    return fallbackTab();
  }
}

// 单点装配：对外仅暴露 SongLib 一个对象，对象浅冻结，防止外部替换方法
window.SongLib = Object.freeze({ list, getTab });
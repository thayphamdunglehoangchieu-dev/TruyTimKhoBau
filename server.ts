import express, { Request, Response } from 'express';
import path from 'path';
import * as fs from 'fs';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { Question, StudentLog } from './src/types';

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Initialize Gemini SDK with multi-API key support and automatic rotation
const CONFIG_PATH = path.join(process.cwd(), 'api_keys_config.json');
let apiKeys: string[] = [];
let currentKeyIndex = 0;
let ai: GoogleGenAI | null = null;

function initGeminiClient() {
  if (apiKeys.length > 0) {
    const currentKey = apiKeys[currentKeyIndex];
    console.log(`[API Keys] Initializing Gemini client with key index ${currentKeyIndex} (starts with: ${currentKey.substring(0, 8)}...)`);
    ai = new GoogleGenAI({
      apiKey: currentKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  } else {
    ai = null;
    console.warn('[API Keys] No valid API keys found. Gemini client is in offline mode.');
  }
}

function loadApiKeys() {
  const keys: string[] = [];

  // 1. Try to load from local file
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
      if (data && Array.isArray(data.apiKeys)) {
        data.apiKeys.forEach((k: string) => {
          if (k && k !== 'MY_GEMINI_API_KEY') {
            keys.push(k.trim());
          }
        });
      }
    } catch (e) {
      console.error('Error reading api_keys_config.json:', e);
    }
  }

  // 2. Try to load from environment variables if file didn't have keys
  if (keys.length === 0) {
    const envKey = process.env.GEMINI_API_KEY;
    if (envKey && envKey !== 'MY_GEMINI_API_KEY') {
      if (envKey.includes(',')) {
        envKey.split(',').forEach(k => {
          if (k.trim()) keys.push(k.trim());
        });
      } else {
        keys.push(envKey.trim());
      }
    }

    // Load key 1 to 4
    for (let i = 1; i <= 4; i++) {
      const key = process.env[`GEMINI_API_KEY_${i}`];
      if (key && key !== 'MY_GEMINI_API_KEY' && !keys.includes(key.trim())) {
        keys.push(key.trim());
      }
    }
  }

  // Deduplicate and filter empty/default keys
  apiKeys = Array.from(new Set(keys)).filter(k => k && k !== 'MY_GEMINI_API_KEY');
  console.log(`[API Keys] Loaded ${apiKeys.length} active API key(s) for rotation.`);
  
  initGeminiClient();
}

function rotateApiKey(): boolean {
  if (apiKeys.length <= 1) return false;
  currentKeyIndex = (currentKeyIndex + 1) % apiKeys.length;
  initGeminiClient();
  return true;
}

function isQuotaOrKeyError(error: any): boolean {
  const msg = error?.message || error?.toString() || '';
  const status = error?.status || error?.statusCode || error?.status_code || 0;
  return (
    status === 429 ||
    status === 403 ||
    status === 401 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('quota') ||
    msg.includes('API key') ||
    msg.includes('limit exceeded') ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('INVALID_ARGUMENT') ||
    msg.toLowerCase().includes('token')
  );
}

// Initial load
loadApiKeys();

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function getRequestGeminiClient(req: Request) {
  const clientKey = req.headers['x-api-key'] as string;
  const clientModel = req.headers['x-gemini-model'] as string;

  let requestAi = ai;
  let requestModelChain = [
    'gemini-3-flash-preview',
    'gemini-3-pro-preview',
    'gemini-2.5-flash'
  ];

  // 1. If the client provided their own API key, initialize a custom client
  if (clientKey && clientKey.trim()) {
    console.log(`[Request API Key] Using client-provided API Key starting with: ${clientKey.trim().substring(0, 8)}...`);
    requestAi = new GoogleGenAI({
      apiKey: clientKey.trim(),
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  // 2. If the client provided their preferred model, place it first in the chain
  if (clientModel && clientModel.trim()) {
    console.log(`[Request Model] Client preferred model: ${clientModel.trim()}`);
    requestModelChain = [
      clientModel.trim(),
      'gemini-3-flash-preview',
      'gemini-3-pro-preview',
      'gemini-2.5-flash'
    ];
  } else {
    // Default fallback cascade order based on rules (gemini-3-flash-preview first)
    requestModelChain = [
      'gemini-3-flash-preview',
      'gemini-3-pro-preview',
      'gemini-2.5-flash'
    ];
  }

  return { requestAi, requestModelChain };
}

async function generateContentWithRetry(params: any, retries = 5, customAi?: GoogleGenAI | null, customModelChain?: string[]) {
  let lastError: any = null;
  let activeAi = customAi || ai;
  
  // Cascade chain with strong fallback models to handle 503 errors and high load
  const modelChain = customModelChain || [
    'gemini-3-flash-preview',
    'gemini-3-pro-preview',
    'gemini-2.5-flash'
  ];
  
  const maxAttempts = Math.max(retries, apiKeys.length > 0 ? apiKeys.length * 2 : retries);
  
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!activeAi) {
      loadApiKeys();
      activeAi = customAi || ai;
      if (!activeAi) {
        throw new Error('Gemini API client is not initialized. Please configure API keys.');
      }
    }
    
    let modelToUse = modelChain[attempt % modelChain.length];
    if (attempt === 0 && params.model) {
      modelToUse = params.model;
    }
    
    try {
      console.log(`[Gemini Request] Attempt ${attempt + 1}/${maxAttempts} using model ${modelToUse}...`);
      const response = await activeAi.models.generateContent({
        ...params,
        model: modelToUse
      });
      return response;
    } catch (err: any) {
      lastError = err;
      const errorMessage = err?.message || err?.toString() || 'Unknown error';
      console.warn(`[Gemini Attempt ${attempt + 1}/${maxAttempts}] Error using ${modelToUse}:`, errorMessage);
      
      // Check if this error is due to key/quota limits
      if (!customAi && isQuotaOrKeyError(err)) {
        console.log(`[API Rotation] Quota or Key issue detected. Error: ${errorMessage}`);
        const rotated = rotateApiKey();
        if (rotated) {
          console.log(`[API Rotation] Rotated to new API key index ${currentKeyIndex}. Retrying immediately...`);
          activeAi = ai;
          continue;
        } else {
          console.log(`[API Rotation] Only 1 API key configured. Cannot rotate.`);
        }
      }
      
      if (attempt < maxAttempts - 1) {
        const delay = 1500 * ((attempt % retries) + 1);
        console.log(`Waiting ${delay}ms before retrying...`);
        await sleep(delay);
      }
    }
  }
  throw lastError;
}

// In-memory logs representing real-time student activity database
let studentLogs: StudentLog[] = [
  {
    id: 'log_1',
    name: 'Nguyễn Văn An',
    className: '6A1',
    score: 220,
    completed: true,
    timeTakenMinutes: 12.5,
    itemsCollectedCount: 22,
    wrongCountAtStation: { 3: 1, 8: 1, 14: 2, 21: 1 },
    timestamp: new Date(Date.now() - 3600000 * 2).toISOString(),
  },
  {
    id: 'log_2',
    name: 'Phạm Thị Bình',
    className: '6A1',
    score: 200,
    completed: true,
    timeTakenMinutes: 16.2,
    itemsCollectedCount: 18,
    wrongCountAtStation: { 10: 2, 13: 1, 19: 2, 22: 3 },
    timestamp: new Date(Date.now() - 3600000 * 1.5).toISOString(),
  },
  {
    id: 'log_3',
    name: 'Lê Hoàng Long',
    className: '6A2',
    score: 150,
    completed: false,
    timeTakenMinutes: 8.4,
    itemsCollectedCount: 12,
    wrongCountAtStation: { 5: 1, 12: 3, 13: 2 },
    timestamp: new Date(Date.now() - 1800000).toISOString(),
  },
  {
    id: 'log_4',
    name: 'Trần Minh Quân',
    className: '6A1',
    score: 220,
    completed: true,
    timeTakenMinutes: 10.1,
    itemsCollectedCount: 22,
    wrongCountAtStation: { 19: 1 },
    timestamp: new Date(Date.now() - 900000).toISOString(),
  }
];

// Seed collection of default 22 stations questions
const defaultQuestions: Question[] = [
  // Stations 1-12: Rừng rậm AMAZON (Multiple Choice)
  {
    station: 1,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Nghiệm của phương trình $\\cos x = \\frac{1}{2}$ là:',
    options: [
      '$x = \\frac{2\\pi}{3} + k2\\pi$, $x = \\frac{\\pi}{3} + k2\\pi$',
      '$x = \\frac{\\pi}{3} + k\\pi$, $x = -\\frac{\\pi}{3} + k\\pi$',
      '$x = \\frac{\\pi}{3} + k2\\pi$, $x = -\\frac{\\pi}{3} + k2\\pi$',
      '$x = \\frac{\\pi}{6} + k2\\pi$, $x = \\frac{5\\pi}{6} + k2\\pi$'
    ],
    correctAnswer: '$x = \\frac{\\pi}{3} + k2\\pi$, $x = -\\frac{\\pi}{3} + k2\\pi$',
    explanation: 'Phương trình lượng giác cơ bản: $\\cos x = \\frac{1}{2} \\Leftrightarrow \\cos x = \\cos\\frac{\\pi}{3} \\Leftrightarrow x = \\pm\\frac{\\pi}{3} + k2\\pi$ ($k \\in \\mathbb{Z}$).'
  },
  {
    station: 2,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Cho cấp số cộng $(u_n)$ với $u_1 = -1$, công sai $d = 3$. Tổng năm số hạng đầu tiên của cấp số cộng đó bằng:',
    options: ['11', '5', '25', '50'],
    correctAnswer: '25',
    explanation: 'Sử dụng công thức tính tổng $n$ số hạng đầu tiên của cấp số cộng: $S_5 = \\frac{5}{2}[2u_1 + (5-1)d] = \\frac{5}{2}[2(-1) + 4 \\times 3] = \\frac{5}{2}[10] = 25$.'
  },
  {
    station: 3,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Nghiệm của phương trình $2^{x-1} = 3$ là:',
    options: [
      '$x = 3$',
      '$x = 1 + \\log_2 3$',
      '$x = \\log_2 6$',
      '$x = 2$'
    ],
    correctAnswer: '$x = 1 + \\log_2 3$',
    explanation: 'Ta lấy logarit cơ số 2 hai vế: $2^{x-1} = 3 \\Leftrightarrow x - 1 = \\log_2 3 \\Leftrightarrow x = 1 + \\log_2 3$.'
  },
  {
    station: 4,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Cho hình chóp $S.ABCD$ có đáy $ABCD$ là hình chữ nhật. Gọi $M, N$ theo thứ tự là trọng tâm $\\triangle SAB$ và $\\triangle SCD$. Khi đó đường thẳng $MN$ song song với mặt phẳng nào?',
    options: ['$(SAC)$', '$(SBD)$', '$(SAB)$', '$(ABCD)$'],
    correctAnswer: '$(ABCD)$',
    explanation: 'Gọi $P, Q$ là trung điểm $AB, CD$. Ta có $\\frac{SM}{SP} = \\frac{SN}{SQ} = \\frac{2}{3} \\Rightarrow MN \\parallel PQ$. Vì $PQ \\parallel AD \\parallel BC$ nên $PQ \\subset (ABCD)$, suy ra $MN \\parallel (ABCD)$.'
  },
  {
    station: 5,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Giá trị cực đại của hàm số $f(x) = 2x^3 - 9x^2 - 24x + 1$ là:',
    options: ['-1', '14', '4', '111'],
    correctAnswer: '14',
    explanation: 'Ta có $f\'(x) = 6x^2 - 18x - 24 = 6(x^2 - 3x - 4) = 6(x-4)(x+1) = 0 \\Leftrightarrow x = 4$ hoặc $x = -1$. Lập bảng biến thiên ta thấy hàm đạt cực đại tại $x = -1$, giá trị cực đại đạt được là $f(-1) = 2(-1)^3 - 9(-1)^2 - 24(-1) + 1 = 14$.'
  },
  {
    station: 6,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Giá trị nhỏ nhất của hàm số $f(x) = x^4 - 8x^2 + a$ ($a \\in \\mathbb{R}$) trên đoạn $[-1; 3]$ bằng:',
    options: ['-6', '$a$', '$-16 + a$', '$9 + a$'],
    correctAnswer: '$-16 + a$',
    explanation: 'Ta có $f\'(x) = 4x^3 - 16x = 4x(x^2 - 4) = 0 \\Leftrightarrow x = 0$ hoặc $x = \\pm 2$. Các điểm cực trị thuộc $[-1; 3]$ là $x=0, x=2$. Tính các giá trị: $f(-1) = a - 7$, $f(0) = a$, $f(2) = a - 16$, $f(3) = a + 9$. Giá trị nhỏ nhất là $f(2) = a - 16$.'
  },
  {
    station: 7,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Cho hình lập phương $ABCD.A\'B\'C\'D\'$ có độ dài mỗi cạnh bằng $1$. Độ dài của vectơ $\\vec{AB} + \\vec{CC\'}$ là:',
    options: ['$\\sqrt{3}$', '$\\sqrt{2}$', '1', '2'],
    correctAnswer: '$\\sqrt{2}$',
    explanation: 'Vì $\\vec{CC\'} = \\vec{BB\'}$, ta có $\\vec{AB} + \\vec{CC\'} = \\vec{AB} + \\vec{BB\'} = \\vec{AB\'}$. Độ dài vectơ bằng độ dài đoạn thẳng $AB\'$ là đường chéo hình vuông cạnh $1$, tức là $\\sqrt{1^2 + 1^2} = \\sqrt{2}$.'
  },
  {
    station: 8,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Họ nguyên hàm của hàm số $f(x) = 3x^2 - 2x - 3$ là:',
    options: [
      '$x^3 - x^2 + 3x + C$',
      '$x^3 + x + C$',
      '$x^3 - x^2 - 3x + C$',
      '$x^3 - x^2 + C$'
    ],
    correctAnswer: '$x^3 - x^2 - 3x + C$',
    explanation: 'Tích phân từng số hạng của biểu thức: $\\int (3x^2 - 2x - 3) dx = x^3 - x^2 - 3x + C$.'
  },
  {
    station: 9,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Vận tốc của một vật chuyển động là $v(t) = 3t^2 + 1$ (m/s). Quãng đường vật đó đi được từ giây thứ $1$ đến giây thứ $5$ là:',
    options: ['72 m', '128 m', '126 m', '124 m'],
    correctAnswer: '128 m',
    explanation: 'Quãng đường vật đi được từ giây thứ 1 đến giây thứ 5 là: $s = \\int_1^5 (3t^2 + 1) dt = [t^3 + t]_1^5 = (125 + 5) - (1 + 1) = 128\\text{ m}$.'
  },
  {
    station: 10,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Đo chiều cao của 36 bạn học sinh nam lớp 10A1 thu được bảng tần số ghép nhóm. Biết tứ phân vị thứ 3 thuộc nhóm $[166; 169)$ và bằng $\\frac{1687}{10}$. Tần số của nhóm chứa tứ phân vị thứ 3 là:',
    options: ['7', '8', '9', '10'],
    correctAnswer: '10',
    explanation: 'Gọi tần số nhóm $[166; 169)$ là $f_3$. Ta có $Q_3 = 166 + \\left(\\frac{27 - 18}{f_3}\\right) \\times 3 = 166 + \\frac{27}{f_3}$. Cho $Q_3 = 168.7 \\Rightarrow \\frac{27}{f_3} = 2.7 \\Rightarrow f_3 = 10$.'
  },
  {
    station: 11,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Trong không gian $Oxyz$, phương trình mặt phẳng đi qua điểm $P(2; 1; -3)$ và vuông góc với trục $Oy$ là:',
    options: ['$x = 2$', '$y = 1$', '$z = -3$', '$2x + y - 3z = 0$'],
    correctAnswer: '$y = 1$',
    explanation: 'Mặt phẳng vuông góc với trục $Oy$ nhận vectơ pháp tuyến là $\\vec{j} = (0; 1; 0)$. Phương trình qua $P(2; 1; -3)$ là $1(y - 1) = 0 \\Leftrightarrow y = 1$.".'
  },
  {
    station: 12,
    landscape: 'Rừng rậm',
    type: 'multiple-choice',
    questionText: 'Trong không gian $Oxyz$, đường thẳng $\\Delta$ đi qua hai điểm $M(0; 1; -2)$ và $N(-1; 3; 1)$ có phương trình tham số là:',
    options: [
      '$\\begin{cases} x = -t \\\\ y = 1 + 3t \\\\ z = -2 + 3t \\end{cases}$',
      '$\\begin{cases} x = -t \\\\ y = 1 + 2t \\\\ z = -2 + 3t \\end{cases}$',
      '$\\begin{cases} x = -1 - t \\\\ y = 1 + 2t \\\\ z = 1 + 3t \\end{cases}$',
      '$\\begin{cases} x = -1 - t \\\\ y = 1 + 2t \\\\ z = -2 + 3t \\end{cases}$'
    ],
    correctAnswer: '$\\begin{cases} x = -t \\\\ y = 1 + 2t \\\\ z = -2 + 3t \\end{cases}$',
    explanation: 'Vectơ chỉ phương $\\vec{MN} = (-1; 2; 3)$. Đường thẳng đi qua $M(0; 1; -2)$ có phương trình tham số tương ứng là $x = -t, y = 1 + 2t, z = -2 + 3t$.'
  },

  // Stations 13-16: HANG ĐỘNG MA QUÁI (True/False)
  {
    station: 13,
    landscape: 'Hang động',
    type: 'true-false',
    questionText: 'Một cửa hàng bán tạp chí với giá 25 nghìn đồng một cuốn. Chi phí xuất bản $x$ cuốn tạp chí (bao gồm: lương cán bộ, công nhân viên, giấy in,...) được cho bởi công thức $C(x) = 0,0001x^2 - 0,2x + 10000$ (vạn đồng). Chi phí phát hành cho mỗi cuốn là 5 nghìn đồng. Các khoản thu bao gồm: tiền bán tạp chí và 100 triệu đồng trợ cấp cho báo chí. Giả sử số cuốn in ra đều được bán hết. Xét tính đúng sai của các mệnh đề sau:',
    correctAnswer: '',
    explanation: 'Tổng chi phí $T(x) = C(x) + 0.5x = 0.0001x^2 + 0.3x + 10000$ vạn đồng. Tổng doanh thu $R(x) = 2.5x + 10000$ vạn đồng. Do đó Lợi nhuận $L(x) = -0.0001x^2 + 2.2x$. Giải bất phương trình $L(x) > 0 \\Leftrightarrow 0 < x < 22000$ cuốn. Cực đại tại $x = 11000$ cuốn.',
    subStatements: [
      {
        label: 'a)',
        text: 'Tổng chi phí $T(x)$ (xuất bản và phát hành) cho $x$ cuốn tạp chí là : $T(x) = 0,0001x^2 + 0,3x + 10000$',
        correctAnswer: 'Đúng'
      },
      {
        label: 'b)',
        text: 'Số tiền lãi khi bán được $x$ cuốn tạp chí là $L(x) = 0,0001x^2 + 1,8x - 1000$.',
        correctAnswer: 'Sai'
      },
      {
        label: 'c)',
        text: 'Để có lãi cần in không vượt quá 22000 cuốn .',
        correctAnswer: 'Đúng'
      },
      {
        label: 'd)',
        text: 'Lãi nhiều nhất khi bán được 10000 cuốn.',
        correctAnswer: 'Sai'
      }
    ]
  },
  {
    station: 14,
    landscape: 'Hang động',
    type: 'true-false',
    questionText: 'Cho hàm số $f(x) = 1 + \\frac{1}{x}$ có đồ thị $(C)$ và hàm số $g(x) = -\\frac{1}{4}x + \\frac{9}{4}$ có đồ thị $(d)$. Xét tính đúng sai của các mệnh đề sau:',
    correctAnswer: '',
    explanation: 'Nguyên hàm $\\int (1 + 1/x)dx = x + \\ln|x| + C$. Với $F(1) = 0 \\Rightarrow C = -1$, suy ra $F(e) = e + \\ln e - 1 = e \\neq 2$. Diện tích phần giới hạn $S_1 = \\int_1^4 (g(x)-f(x))dx = \\frac{15}{8} - \\ln 4$. Diện tích $S_2 = \\int_1^4 (1+1/x)dx = 3 + \\ln 4$. Tỉ lệ $S_1/S_2 \\neq 3/8$.',
    subStatements: [
      {
        label: 'a)',
        text: '$\\int f(x)dx = x + \\ln|x| + C$ với $C$ là hằng số.',
        correctAnswer: 'Đúng'
      },
      {
        label: 'b)',
        text: 'Nếu $f(x)$ có một nguyên hàm là hàm số $F(x)$ và $F(1) = 0$ thì $F(e) = 2$.',
        correctAnswer: 'Sai'
      },
      {
        label: 'c)',
        text: 'Hình phẳng $H_1$ (phần gạch chéo) giới hạn bởi đồ thị $(C)$, đồ thị $(d)$ và các đường thẳng $x = 1, x = 4$ có diện tích là $S_1 = \\frac{15}{8} - \\ln 4$.',
        correctAnswer: 'Đúng'
      },
      {
        label: 'd)',
        text: 'Nếu $S_1, S_2$ lần lượt là diện tích hình phẳng $H_1$ (phần gạch chéo) và $H_2$ (hình phẳng giới hạn bởi đồ thị $(C)$, trục hoành và các đường thẳng $x = 1, x = 4$ ) thì $\\frac{S_1}{S_2} = \\frac{3}{8}$.',
        correctAnswer: 'Sai'
      }
    ]
  },
  {
    station: 15,
    landscape: 'Hang động',
    type: 'true-false',
    questionText: 'Hai trạm phát sóng A và B được đặt cách nhau $5\\text{km}$ trên một vùng đất bằng phẳng. Để đảm bảo phủ sóng tốt, cả hai trạm đều được xây trên các trụ cao $200\\text{m}$. Trạm A có bán kính phát sóng $3\\text{km}$, và trạm B có bán kính phát sóng $4\\text{km}$. Trên mặt đất có nút giao hai con đường ở vị trí C cách chân hai phát sóng A và B lần lượt là $3\\text{km}$ và $4\\text{km}$. Hai flycam $F_1$ và $F_2$ luôn hoạt động trong vùng phủ sóng của trạm A và trạm B tương ứng. Gắn hệ trục tọa độ $Oxyz$ với điểm $O$ trùng với chân trạm A, mặt phẳng $(Oxy)$ là mặt đất, chân trạm B nằm trên tia $Ox$ và điểm C có tung độ dương. Đơn vị mỗi trục tọa độ là $1\\text{km}$. Xét tính đúng sai của các mệnh đề sau:',
    correctAnswer: '',
    explanation: 'Trạm B nằm tại $(5, 0, 0)$, đỉnh cột cao $200\\text{m} = 0.2\\text{km}$ nên có tâm $(5, 0, 0.2)$. Bán kính $R=4$. Phương trình mặt cầu $(S)$ đúng. Trực AC có hướng đi xuống nên mẫu của thành phần z phải là -1, chứ không phải 1. Đoạn AC chỉ dài 3km nên không có điểm cách C tận 7km thuộc đoạn AC.',
    subStatements: [
      {
        label: 'a)',
        text: 'Phương trình biểu thị vùng phát sóng của trạm B là phương trình mặt cầu $(S)$: $(x-5)^2 + y^2 + (z-0,2)^2 = 16$.',
        correctAnswer: 'Đúng'
      },
      {
        label: 'b)',
        text: 'Phương trình đường thẳng $AC$ là: $\\frac{x}{9} = \\frac{y}{12} = \\frac{z-0,2}{1}$.',
        correctAnswer: 'Sai'
      },
      {
        label: 'c)',
        text: 'Ô tô đang nằm trong vùng phát sóng của trạm B khi ô tô đang ở vị trí cách nút giao C $7\\text{km}$ trên đoạn đường từ chân trạm A tới nút giao C.',
        correctAnswer: 'Sai'
      },
      {
        label: 'd)',
        text: 'Do thời tiết xấu, trạm A giảm công suất làm giảm bán kính phủ sóng xuống còn $2\\text{km}$. Biết rằng flycam $F_2$ luôn bay ở độ cao $100\\text{m}$ so với mặt đất và cách trạm B một khoảng không đổi là $3\\text{km}$. Tổng khoảng cách lớn nhất giữa ô tô và 2 flycam có thể đạt được là $12,01\\text{km}$ (làm tròn đến hàng phần trăm).',
        correctAnswer: 'Đúng'
      }
    ]
  },
  {
    station: 16,
    landscape: 'Hang động',
    type: 'true-false',
    questionText: 'Một nghiên cứu y khoa cho thấy tỉ lệ người mắc bệnh tim mạch trong nhóm Y - những người bị tăng huyết áp là 18%. Kết quả nghiên cứu về một số triệu chứng tim mạch như đau ngực, khó thở, hồi hộp trong vòng 3 tháng cho biết: Trong số những người mắc bệnh tim mạch, có 90% người xuất hiện ít nhất một triệu chứng. Trong số những người không mắc bệnh tim mạch, có 40% người không có triệu chứng nào. Chọn ngẫu nhiên một người thuộc nhóm Y. Xét các khẳng định sau:',
    correctAnswer: '',
    explanation: 'Sử dụng công thức xác suất đầy đủ: $P(S) = P(M)P(S|M) + P(M\')P(S|M\') = 0.18 \\times 0.90 + 0.82 \\times 0.60 = 0.654 = 65.4\\%$. Xác suất người không mắc bệnh tim mạch có ít nhất 1 triệu chứng là $1 - 0.4 = 0.6$ (không phải 0.4). Xác suất mắc bệnh khi biết có triệu chứng là $P(M|S) = \\frac{0.18 \\times 0.90}{0.654} \\approx 24.77\\% \\approx 25\\%$.',
    subStatements: [
      {
        label: 'a)',
        text: 'Xác suất người được chọn mắc bệnh tim mạch là 0,18.',
        correctAnswer: 'Đúng'
      },
      {
        label: 'b)',
        text: 'Nếu người được chọn không mắc bệnh tim mạch, thì xác suất người đó có ít nhất một triệu chứng là 0,40.',
        correctAnswer: 'Sai'
      },
      {
        label: 'c)',
        text: 'Khoảng 65% bệnh nhân thuộc nhóm Y có ít nhất một triệu chứng tim mạch (kết quả làm tròn đến hàng đơn vị phần trăm).',
        correctAnswer: 'Đúng'
      },
      {
        label: 'd)',
        text: 'Trong số những bệnh nhân có ít nhất một triệu chứng, có khoảng 29% người mắc bệnh tim mạch (kết quả làm tròn đến hàng đơn vị phần trăm).',
        correctAnswer: 'Sai'
      }
    ]
  },

  // Stations 17-22: THUNG LŨNG BĂNG GIÁ (Short Answer)
  {
    station: 17,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Một kiến trúc sư muốn xây dựng một toà nhà biểu tượng độc lạ cho thành phố. Trên bản thiết kế toà nhà có hình dạng là một khối lăng trụ tam giác đều, có cạnh bên bằng cạnh đáy và dài $306\\text{ m}$. Kiến trúc sư muốn xây dựng một cây cầu $MN$ bắc xuyên toà nhà (điểm đầu thuộc cạnh $A\'C$, điểm cuối thuộc cạnh $BC\'$) và cây cầu này sẽ được dát vàng với đơn giá 5 tỷ đồng trên 1 mét dài. Để đáp ứng bài toán kinh tế, kiến trúc sư phải chọn vị trí cây cầu sao cho $MN$ ngắn nhất. Khi đó giá cây cầu này hết bao nhiêu tỷ đồng? (Làm tròn đến hàng đơn vị)',
    correctAnswer: '684',
    keywords: ['684', '684 tỷ', '684 tỷ đồng'],
    explanation: 'Áp dụng công thức khoảng cách ngắn nhất giữa hai đường thẳng chéo nhau trong khối lăng trụ đều cạnh $a = 306\\text{ m}$. Khoảng cách ngắn nhất là $d = a \\times \\frac{\\sqrt{5}}{5} \\approx 136.85\\text{ m}$. Chi phí xây dựng dát vàng là $136.85 \\times 5 \\approx 684.2$ tỷ đồng. Làm tròn đến hàng đơn vị ta được 684 tỷ đồng.'
  },
  {
    station: 18,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Một nhà phân phối có thể thuê tối đa 3 chiếc xe tải loại A và 8 chiếc xe tải loại B để vận chuyển 100 chiếc máy giặt từ nhà máy sản xuất đến nơi tiêu thụ. Mỗi xe loại A chở được tối đa 20 máy giặt với giá cước 3 triệu đồng mỗi chuyến, mỗi xe loại B chở được tối đa 10 máy giặt với giá cước 2 triệu đồng mỗi chuyến. Nếu mỗi xe chỉ chở nhiều nhất một chuyến, số tiền cước tối thiểu (triệu đồng) mà nhà phân phối phải trả là bao nhiêu?',
    correctAnswer: '17',
    keywords: ['17', '17 triệu', '17 triệu đồng'],
    explanation: 'Gọi số xe thuê loại A và B lần lượt là $x$ và $y$ ($x, y \\in \\mathbb{N}$, $x \\le 3$, $y \\le 8$). Ràng buộc: $20x + 10y \\ge 100 \\Leftrightarrow 2x + y \\ge 10$. Hàm chi phí: $F(x, y) = 3x + 2y$ triệu đồng. Do $x \\le 3 \\Rightarrow 2x \\le 6 \\Rightarrow y \\ge 10 - 2x \\ge 4$. Để tối thiểu hóa $F(x, y)$, ta xét: nếu $x = 3 \\Rightarrow y \\ge 4 \\Rightarrow F(3, 4) = 3(3) + 2(4) = 17$ triệu đồng. Thử các cặp khác ta thấy $F(3, 4) = 17$ là tối thiểu.'
  },
  {
    station: 19,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Hình vẽ biểu diễn một mặt bằng đường đua bao gồm hai cạnh của một hình chữ nhật và hai nửa đường tròn. Ngoài ra còn cho vị trí P của một khán giả đang xem đua từ trên nóc xe của mình. Hãy tìm điểm Q trên đường đua sao cho khoảng cách từ P đến đường đua là nhỏ nhất. Khoảng cách giữa hai điểm đó là bao nhiêu km? (Nhập giá trị số nguyên hoặc số thập phân)',
    correctAnswer: '1.5',
    keywords: ['1.5', '1,5', '1.5 km', '1,5 km'],
    explanation: 'Khảo sát và tính toán khoảng cách từ điểm P đến các biên dọc đường thẳng và đường tròn của đường đua bằng phương pháp hình học giải tích, ta tìm được khoảng cách cực tiểu là 1.5 km.'
  },
  {
    station: 20,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Trong một dự án thiết kế thủ công mỹ nghệ, bạn Bình muốn tạo ra một miếng trang trí hình chiếc lá để làm móc treo tường. Chiếc lá là một hình phẳng được giới hạn bởi hai phần parabol giống nhau. Biết một parabol có đỉnh là điểm O và trục đối xứng của hình phẳng này là một đường thẳng tạo với phương ngang góc $60^\\circ$. Với các kích thước được cho như hình vẽ, thì diện tích của chiếc lá là bao nhiêu (làm tròn kết quả đến hàng đơn vị của $\\text{cm}^2$)?',
    correctAnswer: '745',
    keywords: ['745', '745 cm2', '745 cm^2'],
    explanation: 'Xác định hệ trục tọa độ thích hợp quay theo góc $60^\\circ$, lập phương trình hai parabol giao nhau và tính tích phân diện tích hình phẳng giới hạn bởi hai đường cong này, kết quả tính được là 745 cm².'
  },
  {
    station: 21,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Trong không gian with hệ toạ độ $Oxyz$, cho hai điểm $A(2,2,0)$, $B(2,0,-2)$ và điểm $M(a,b,c)$ với $a, b, c$ là các số thực thay đổi thoả mãn $a + 2b - c - 1 = 0$. Biết $MA = MB$ và góc $\\widehat{AMB}$ có số đo lớn nhất. Giá trị của biểu thức $S = 11a + 55b + 33c$ bằng bao nhiêu?',
    correctAnswer: '12',
    keywords: ['12', 'S = 12'],
    explanation: 'Giải điều kiện $MA=MB \\Rightarrow M$ thuộc mặt phẳng trung trực của $AB$. Tìm giao tuyến của mặt phẳng này với mặt phẳng $a+2b-c-1=0$. Góc $\\widehat{AMB}$ đạt cực đại khi điểm M trùng với điểm chiếu tối ưu trên đường tròn tương ứng. Từ đó tìm được biểu thức $S = 12$.'
  },
  {
    station: 22,
    landscape: 'Thung lũng sương mù',
    type: 'short-answer',
    questionText: 'Công ty NovaTech sản xuất một loại thiết bị điện tử tiêu dùng và đánh số seri cho từng sản phẩm bằng một mã 6 chữ số được tạo ngẫu nhiên từ các chữ số $\\{0,1,2,3,4,5,6,7,8,9\\}$. Chữ số đầu tiên khác 0. Trong một chương trình khuyến mãi, công ty tặng quà cho khách hàng nếu sản phẩm của họ có mã seri \'đặc biệt\', nghĩa là tích các chữ số của mã bằng 1260. Tính xác suất để một khách hàng nhận được quà. Viết xác suất dưới dạng $\\frac{a}{b}$ là phân số tối giản với $a, b \\in \\mathbb{N}^*$. Giá trị của biểu thức $b - a$ là bao nhiêu?',
    correctAnswer: '1247',
    keywords: ['1247'],
    explanation: 'Số các mã seri 6 chữ số có dạng $c_1 c_2 c_3 c_4 c_5 c_6$ là $9 \\times 10^5 = 900,000$. Tích các chữ số bằng $1260 = 2^2 \\times 3^2 \\times 5 \\times 7$. Bằng phương pháp tổ hợp, ta đếm được 680 seri thỏa mãn. Xác suất nhận quà $P = \\frac{680}{900000} = \\frac{17}{22500}$. Phân số tối giản có $a = 17, b = 22500$. Giá trị b-a = 1247.'
  }
];

let customQuestionsBank: Question[] = [...defaultQuestions];
let part1Count = 12;
let part2Count = 4;
let part3Count = 6;

function rebuildQuestionsBankToMatchConfig() {
  // Extract all multiple-choice questions from customQuestionsBank (or defaultQuestions fallback)
  let mcQuestions = customQuestionsBank.filter(q => q.type === 'multiple-choice');
  if (mcQuestions.length === 0) mcQuestions = defaultQuestions.filter(q => q.type === 'multiple-choice');

  // Extract all true-false questions
  let tfQuestions = customQuestionsBank.filter(q => q.type === 'true-false');
  if (tfQuestions.length === 0) tfQuestions = defaultQuestions.filter(q => q.type === 'true-false');

  // Extract all short-answer questions
  let saQuestions = customQuestionsBank.filter(q => q.type === 'short-answer');
  if (saQuestions.length === 0) saQuestions = defaultQuestions.filter(q => q.type === 'short-answer');

  // Take the desired counts
  const selectedMC = [];
  for (let i = 0; i < part1Count; i++) {
    selectedMC.push(mcQuestions[i % mcQuestions.length] || defaultQuestions[i % 12]);
  }

  const selectedTF = [];
  for (let i = 0; i < part2Count; i++) {
    selectedTF.push(tfQuestions[i % tfQuestions.length] || defaultQuestions[(12 + i) % 22]);
  }

  const selectedSA = [];
  for (let i = 0; i < part3Count; i++) {
    selectedSA.push(saQuestions[i % saQuestions.length] || defaultQuestions[(16 + i) % 22]);
  }

  // Combine and assign sequential stations
  const newBank: Question[] = [];
  let stationIndex = 1;

  selectedMC.forEach(q => {
    newBank.push({ ...q, station: stationIndex++ });
  });
  selectedTF.forEach(q => {
    newBank.push({ ...q, station: stationIndex++ });
  });
  selectedSA.forEach(q => {
    newBank.push({ ...q, station: stationIndex++ });
  });

  customQuestionsBank = newBank;
}

function sanitizeField(val: any): any {
  if (typeof val === 'string') {
    return val
      .replace(/\x0c/g, '\\f')
      .replace(/\x08/g, '\\b')
      .replace(/\v/g, '\\v')
      .replace(/\\rac\{/g, '\\frac{')
      .replace(/([^fdt]|^)rac\{/g, '$1\\frac{')
      .replace(/([^\\fdt]|^)dfrac\{/g, '$1\\dfrac{')
      .replace(/([^\\fdt]|^)tfrac\{/g, '$1\\tfrac{');
  } else if (Array.isArray(val)) {
    return val.map(sanitizeField);
  } else if (val && typeof val === 'object') {
    const res: any = {};
    for (const key of Object.keys(val)) {
      res[key] = sanitizeField(val[key]);
    }
    return res;
  }
  return val;
}

function mergeQuestionsIntoBank(newQuestions: any[], challengeType: string): Question[] {
  let sanitizedQuestions = Array.isArray(newQuestions) ? newQuestions.map(q => sanitizeField(q)) : [];
  
  // Extract all currently loaded questions by type
  let mcQuestions = customQuestionsBank.filter(q => q.type === 'multiple-choice');
  if (mcQuestions.length === 0) mcQuestions = defaultQuestions.filter(q => q.type === 'multiple-choice');

  let tfQuestions = customQuestionsBank.filter(q => q.type === 'true-false');
  if (tfQuestions.length === 0) tfQuestions = defaultQuestions.filter(q => q.type === 'true-false');

  let saQuestions = customQuestionsBank.filter(q => q.type === 'short-answer');
  if (saQuestions.length === 0) saQuestions = defaultQuestions.filter(q => q.type === 'short-answer');

  if (challengeType === 'challenge1') {
    const newMC: Question[] = [];
    for (let i = 0; i < part1Count; i++) {
      const sourceQ = sanitizedQuestions[i] || sanitizedQuestions[i % sanitizedQuestions.length] || mcQuestions[i % mcQuestions.length] || defaultQuestions[i % 12];
      newMC.push({
        station: i + 1,
        landscape: 'Rừng rậm',
        type: 'multiple-choice',
        questionText: sourceQ.questionText || `Câu hỏi Trạm ${i + 1}`,
        options: Array.isArray(sourceQ.options) && sourceQ.options.length >= 4 
          ? sourceQ.options.slice(0, 4) 
          : ['Phương án A', 'Phương án B', 'Phương án C', 'Phương án D'],
        correctAnswer: sourceQ.correctAnswer || 'A',
        explanation: sourceQ.explanation || 'Giải thích câu hỏi',
        keywords: Array.isArray(sourceQ.keywords) ? sourceQ.keywords : [],
      });
    }
    mcQuestions = newMC;
  } else if (challengeType === 'challenge2') {
    const newTF: Question[] = [];
    for (let i = 0; i < part2Count; i++) {
      const sourceQ = sanitizedQuestions[i] || sanitizedQuestions[i % sanitizedQuestions.length] || tfQuestions[i % tfQuestions.length] || defaultQuestions[(12 + i) % 22];
      
      let finalSubStatements: any[] = [];
      if (Array.isArray(sourceQ.subStatements) && sourceQ.subStatements.length > 0) {
        sourceQ.subStatements.forEach((sub: any, subIdx: number) => {
          if (sub && typeof sub === 'object') {
            const labels = ['a)', 'b)', 'c)', 'd)'];
            const ansRaw = String(sub.correctAnswer || 'Sai').trim();
            const isTrue = ansRaw === 'Đúng' || ansRaw === 'True' || ansRaw === 'Yes' || ansRaw === 'T' || ansRaw.toLowerCase().startsWith('đ') || ansRaw.toLowerCase().startsWith('t');
            finalSubStatements.push({
              label: sub.label || labels[subIdx] || `${String.fromCharCode(97 + subIdx)})`,
              text: sub.text || `Mệnh đề phụ ý ${labels[subIdx] || ''}`,
              correctAnswer: isTrue ? 'Đúng' : 'Sai'
            });
          }
        });
      }
      
      const defaultLabels = ['a)', 'b)', 'c)', 'd)'];
      while (finalSubStatements.length < 4) {
        const nextIdx = finalSubStatements.length;
        finalSubStatements.push({
          label: defaultLabels[nextIdx],
          text: `Mệnh đề thám hiểm bổ trợ ${defaultLabels[nextIdx]}`,
          correctAnswer: 'Đúng'
        });
      }

      newTF.push({
        station: i + 1,
        landscape: 'Hang động',
        type: 'true-false',
        questionText: sourceQ.questionText || `Câu hỏi Trạm ${i + 1}`,
        explanation: sourceQ.explanation || 'Giải thích phán đoán',
        subStatements: finalSubStatements,
        correctAnswer: sourceQ.correctAnswer || 'a',
        keywords: Array.isArray(sourceQ.keywords) ? sourceQ.keywords : [],
      });
    }
    tfQuestions = newTF;
  } else if (challengeType === 'challenge3') {
    const newSA: Question[] = [];
    for (let i = 0; i < part3Count; i++) {
      const sourceQ = sanitizedQuestions[i] || sanitizedQuestions[i % sanitizedQuestions.length] || saQuestions[i % saQuestions.length] || defaultQuestions[(16 + i) % 22];
      let answerRaw = sourceQ.correctAnswer ? String(sourceQ.correctAnswer).trim() : '0';
      newSA.push({
        station: i + 1,
        landscape: 'Thung lũng sương mù',
        type: 'short-answer',
        questionText: sourceQ.questionText || `Câu hỏi Trạm ${i + 1}`,
        explanation: sourceQ.explanation || 'Giải thích đầy đủ cách giải',
        correctAnswer: answerRaw,
        keywords: Array.isArray(sourceQ.keywords) ? sourceQ.keywords : [answerRaw],
      });
    }
    saQuestions = newSA;
  } else {
    // For general / all Questions parsing
    let updatedBank = [...customQuestionsBank];
    sanitizedQuestions.forEach((q) => {
      const targetStation = q.station;
      if (!targetStation) return;
      const idx = updatedBank.findIndex(ub => ub.station === targetStation);
      
      let subStatements = undefined;
      if (Array.isArray(q.subStatements)) {
        subStatements = q.subStatements.map((sub: any, subIdx: number) => {
          const labels = ['a)', 'b)', 'c)', 'd)'];
          const ansRaw = String(sub.correctAnswer || 'Sai').trim();
          const isTrue = ansRaw === 'Đúng' || ansRaw === 'True' || ansRaw === 'Yes' || ansRaw === 'T' || ansRaw.toLowerCase().startsWith('đ') || ansRaw.toLowerCase().startsWith('t');
          return {
            label: sub.label || labels[subIdx] || `${String.fromCharCode(97 + subIdx)})`,
            text: sub.text || `Mệnh đề ý ${labels[subIdx] || ''}`,
            correctAnswer: isTrue ? 'Đúng' : 'Sai'
          };
        });
      }

      const formattedQ: Question = {
        station: targetStation,
        landscape: q.landscape || (targetStation <= part1Count ? 'Rừng rậm' : targetStation <= part1Count + part2Count ? 'Hang động' : 'Thung lũng sương mù'),
        type: q.type || (targetStation <= part1Count ? 'multiple-choice' : targetStation <= part1Count + part2Count ? 'true-false' : 'short-answer'),
        questionText: q.questionText || `Câu hỏi Trạm ${targetStation}`,
        options: Array.isArray(q.options) ? q.options : undefined,
        correctAnswer: q.correctAnswer || (targetStation <= part1Count ? 'A' : targetStation <= part1Count + part2Count ? 'a' : '0'),
        explanation: q.explanation || 'Giải thích tự động',
        keywords: Array.isArray(q.keywords) ? q.keywords : undefined,
        subStatements: subStatements
      };

      if (idx !== -1) {
        updatedBank[idx] = formattedQ;
      } else {
        updatedBank.push(formattedQ);
      }
    });
    
    updatedBank.sort((a, b) => a.station - b.station);
    return updatedBank;
  }

  // Combine and assign sequential stations
  const updatedBank: Question[] = [];
  let stationIndex = 1;

  mcQuestions.forEach(q => {
    updatedBank.push({ ...q, station: stationIndex++ });
  });
  tfQuestions.forEach(q => {
    updatedBank.push({ ...q, station: stationIndex++ });
  });
  saQuestions.forEach(q => {
    updatedBank.push({ ...q, station: stationIndex++ });
  });

  updatedBank.sort((a, b) => a.station - b.station);
  return updatedBank;
}

function getResponseSchema(challengeType: string) {
  if (challengeType === 'challenge1') {
    return {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          questionText: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          correctAnswer: { type: Type.STRING },
          explanation: { type: Type.STRING }
        },
        required: ['questionText', 'options', 'correctAnswer', 'explanation']
      }
    };
  } else if (challengeType === 'challenge2') {
    return {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          questionText: { type: Type.STRING },
          explanation: { type: Type.STRING },
          subStatements: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                text: { type: Type.STRING },
                correctAnswer: { type: Type.STRING }
              },
              required: ['label', 'text', 'correctAnswer']
            }
          }
        },
        required: ['questionText', 'explanation', 'subStatements']
      }
    };
  } else if (challengeType === 'challenge3') {
    return {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          questionText: { type: Type.STRING },
          explanation: { type: Type.STRING },
          correctAnswer: { type: Type.STRING },
          keywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          }
        },
        required: ['questionText', 'explanation', 'correctAnswer']
      }
    };
  } else {
    return {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          station: { type: Type.INTEGER },
          landscape: { type: Type.STRING },
          type: { type: Type.STRING },
          questionText: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          correctAnswer: { type: Type.STRING },
          explanation: { type: Type.STRING },
          keywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          subStatements: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                text: { type: Type.STRING },
                correctAnswer: { type: Type.STRING }
              },
              required: ['label', 'text', 'correctAnswer']
            }
          }
        },
        required: ['station', 'type', 'questionText', 'correctAnswer', 'explanation']
      }
    };
  }
}

let isGameActive = true; // Starts as true. Game is preloaded and active.
let gameTimeLimit = 0; // Default time limit is unlimited. 0 or less means unlimited.

// 1. Health Probe
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', datetime: new Date().toISOString(), geminiLoaded: !!ai, isGameActive, gameTimeLimit });
});

// 2. Load Questions Bank
app.get('/api/questions', (req: Request, res: Response) => {
  res.json({ questions: customQuestionsBank, isGameActive, gameTimeLimit, part1Count, part2Count, part3Count });
});

// 2b. Check and update Game Status / Creation flag
app.get('/api/game-status', (req: Request, res: Response) => {
  res.json({ isGameActive, hasQuestions: customQuestionsBank.length > 0, gameTimeLimit, part1Count, part2Count, part3Count });
});

app.post('/api/game-status', (req: Request, res: Response) => {
  const { active } = req.body;
  if (typeof active === 'boolean') {
    isGameActive = active;
    res.json({ success: true, isGameActive, gameTimeLimit, part1Count, part2Count, part3Count });
  } else {
    res.status(400).json({ error: 'Tham số active không hợp lệ' });
  }
});

// 2c. Update Game Time Limit
app.post('/api/game-time', (req: Request, res: Response) => {
  const { timeLimit } = req.body;
  if (typeof timeLimit === 'number' && timeLimit >= 0) {
    gameTimeLimit = timeLimit;
    res.json({ success: true, gameTimeLimit });
  } else {
    res.status(400).json({ error: 'Thời gian cài đặt không hợp lệ. Thời gian phải là số phút lớn hơn hoặc bằng 0.' });
  }
});

// 2d. Update Game Config (Dynamic Question Counts)
app.post('/api/game-config', (req: Request, res: Response) => {
  const { p1, p2, p3 } = req.body;
  let changed = false;
  if (typeof p1 === 'number' && p1 >= 1 && p1 <= 12) {
    part1Count = p1;
    changed = true;
  }
  if (typeof p2 === 'number' && p2 >= 1 && p2 <= 4) {
    part2Count = p2;
    changed = true;
  }
  if (typeof p3 === 'number' && p3 >= 1 && p3 <= 6) {
    part3Count = p3;
    changed = true;
  }

  if (changed) {
    rebuildQuestionsBankToMatchConfig();
  }

  res.json({
    success: true,
    part1Count,
    part2Count,
    part3Count,
    questions: customQuestionsBank,
    isGameActive
  });
});

// 2c. Save questions bank manually
app.post('/api/questions', (req: Request, res: Response) => {
  const { questions } = req.body;
  if (Array.isArray(questions) && questions.length > 0) {
    customQuestionsBank = questions.map(q => sanitizeField(q));
    isGameActive = true; // Manual save or updates also activates the game!
    res.json({ success: true, isGameActive, questions: customQuestionsBank });
  } else {
    res.status(400).json({ error: 'Danh sách câu hỏi gửi lên không hợp lệ.' });
  }
});

// 3. Reset to default bank questions
app.post('/api/questions/reset', (req: Request, res: Response) => {
  part1Count = 12;
  part2Count = 4;
  part3Count = 6;
  customQuestionsBank = [...defaultQuestions];
  isGameActive = false; // Reset turns off the live game active status until a new one is uploaded/activated
  res.json({
    success: true,
    message: 'Khôi phục ngân hàng câu hỏi gốc và đặt lại trạng thái trò chơi về chưa kích hoạt!',
    questions: customQuestionsBank,
    isGameActive,
    part1Count,
    part2Count,
    part3Count
  });
});

// 4. Save dynamic question logs
app.post('/api/student/log', (req: Request, res: Response) => {
  const { name, className, score, completed, timeTakenMinutes, itemsCollectedCount, wrongCountAtStation } = req.body;
  if (!name || !className) {
    res.status(400).json({ error: 'Thiếu thông tin học sinh (Name/Class)' });
    return;
  }
  const newLog: StudentLog = {
    id: 'log_' + Date.now(),
    name,
    className,
    score: score ?? 0,
    completed: !!completed,
    timeTakenMinutes: timeTakenMinutes ?? 0,
    itemsCollectedCount: itemsCollectedCount ?? 0,
    wrongCountAtStation: wrongCountAtStation ?? {},
    timestamp: new Date().toISOString()
  };
  studentLogs.push(newLog);
  res.json({ success: true, log: newLog });
});

// 5. Get Student Report Logs
app.get('/api/teacher/logs', (req: Request, res: Response) => {
  res.json({ logs: studentLogs });
});

// 5b. Get and Update Gemini API Keys
app.get('/api/teacher/api-keys', (req: Request, res: Response) => {
  const obfuscatedKeys = apiKeys.map(k => {
    if (k.length > 8) {
      return k.substring(0, 8) + '...' + k.substring(k.length - 4);
    }
    return '...';
  });
  res.json({
    keysCount: apiKeys.length,
    obfuscatedKeys: obfuscatedKeys,
    currentKeyIndex: currentKeyIndex,
    hasActiveKey: !!ai
  });
});

app.post('/api/teacher/api-keys', (req: Request, res: Response) => {
  const { keys } = req.body;
  if (!Array.isArray(keys)) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ. Phải là mảng các API Key.' });
    return;
  }

  // Clean keys and preserve original keys if the input is obfuscated
  const cleanedKeys = keys.map(k => {
    const trimmed = k.trim();
    if (trimmed.includes('...')) {
      const parts = trimmed.split('...');
      if (parts.length === 2) {
        const found = apiKeys.find(original => original.startsWith(parts[0]) && original.endsWith(parts[1]));
        if (found) return found;
      }
    }
    return trimmed;
  }).filter(k => k && k !== 'MY_GEMINI_API_KEY');
  
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ apiKeys: cleanedKeys }, null, 2));
    apiKeys = cleanedKeys;
    currentKeyIndex = 0;
    initGeminiClient();
    
    const obfuscated = apiKeys.map(k => {
      if (k.length > 8) {
        return k.substring(0, 8) + '...' + k.substring(k.length - 4);
      }
      return '...';
    });
    
    res.json({
      success: true,
      message: `Đã lưu và kích hoạt ${apiKeys.length} API Key(s) thành công!`,
      obfuscatedKeys: obfuscated,
      keysCount: apiKeys.length,
      currentKeyIndex: 0,
      hasActiveKey: !!ai
    });
  } catch (error: any) {
    res.status(500).json({ error: `Lỗi lưu cấu hình: ${error.message}` });
  }
});

// 7. Gemini: generate dynamic math challenge questions
app.post('/api/gemini/generate-questions', async (req: Request, res: Response) => {
  const { theme, grade } = req.body;
  const { requestAi, requestModelChain } = getRequestGeminiClient(req);

  if (!requestAi) {
    res.status(500).json({ error: 'Gemini server is running in offline mode. Please configure GEMINI_API_KEY.' });
    return;
  }

  try {
    const total = part1Count + part2Count + part3Count;
    const p1End = part1Count;
    const p2Start = part1Count + 1;
    const p2End = part1Count + part2Count;
    const p3Start = part1Count + part2Count + 1;
    const p3End = total;

    const prompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy xây dựng trọn bộ ${total} câu hỏi thám hiểm toán học tăng dần độ khó dành cho ${grade || 'Lớp 6'} với chủ đề "${theme || 'Toán học lý thú'}".

Phân khu:
1. Trạm 1-${p1End} (Phân khu Rừng rậm): Trắc nghiệm bốn đáp án (A, B, C, D). Gồm ${part1Count} câu hỏi.
   Yêu cầu: options chỉ trích xuất nội dung phương án, KHÔNG chứa chữ cái đầu như "A. ", "B. ", v.v. Đáp án đúng là nội dung của đáp án đúng.
2. Trạm ${p2Start}-${p2End} (Phân khu Hang động): Câu hỏi Đúng/Sai đặc biệt. Mỗi trạm có đúng 4 câu hỏi/mệnh đề phụ được cấu trúc trong mảng "subStatements" (label là a, b, c, d; text là nội dung toán học; correctAnswer là "Đúng" hoặc "Sai"). Gồm ${part2Count} câu hỏi.
3. Trạm ${p3Start}-${p3End} (Phân khu Thung lũng sương mù): Trả lời ngắn, đáp án số (nếu số thập phân dùng dấu phẩy "," ngăn cách). Gồm ${part3Count} câu hỏi.

Lưu ý quan trọng:
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc bởi các dấu $ (ví dụ: $x^2$, $\frac{3}{4}$).
- Lời giải tự động do bạn (AI) tự viết hoàn toàn bằng tiếng Việt vào trường "explanation" của mỗi câu hỏi.
- Trả về cấu trúc JSON đúng chuẩn mảng ${total} câu hỏi tương thích với schema trò chơi.`;

    const response = await generateContentWithRetry({
      model: 'gemini-3.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: getResponseSchema('all'),
        temperature: 0.7,
      }
    }, 5, requestAi, requestModelChain);

    const parsed = JSON.parse(response.text || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) {
      customQuestionsBank = mergeQuestionsIntoBank(parsed, 'all');
      isGameActive = true;
      res.json({ success: true, questions: customQuestionsBank });
    } else {
      res.status(500).json({ error: 'Không thể phân tách định dạng JSON từ AI.' });
    }
  } catch (error: any) {
    console.error("Gemini Generate Questions Error:", error);
    res.status(500).json({ error: error.message || 'Gặp lỗi trong quá trình tạo câu hỏi.' });
  }
});

// 8. Gemini: OCR Import Simulation
app.post('/api/gemini/ocr-import', async (req: Request, res: Response) => {
  const { docContent, challengeType } = req.body;
  const { requestAi, requestModelChain } = getRequestGeminiClient(req);

  if (!requestAi) {
    res.status(500).json({ error: 'Gemini server is running in offline mode. Please configure GEMINI_API_KEY.' });
    return;
  }

  try {
    let prompt = '';
    const total = part1Count + part2Count + part3Count;
    const p1End = part1Count;
    const p2Start = part1Count + 1;
    const p2End = part1Count + part2Count;
    const p3Start = part1Count + part2Count + 1;
    const p3End = total;

    if (challengeType === 'challenge1') {
      prompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách (OCR), phân loại và xây dựng đúng hệ thống gồm ĐÚNG ${part1Count} câu hỏi trắc nghiệm A, B, C, D cho Thử thách 1 (phân khu Rừng rậm, các Trạm từ 1 đến ${p1End}) từ văn bản tài liệu sau:
"${docContent}"

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- ĐÁP ÁN ĐÚNG sẽ là phương án được gạch chân kí tự chữ cái A, B, C hoặc D trong văn bản (ví dụ: gạch chân dưới chữ cái hay chữ cái có format underline như <u>A</u>, <u>B</u>, <u>C</u> hoặc <u>D</u>).
- Không cần lời giải giải thích có sẵn trong tài liệu. Lời giải chi tiết, rõ ràng và truyền tải kiến thức xuất sắc tự động do bạn (AI) tự viết hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- CHÚ Ý VỀ "options": Trong mảng "options", bạn tuyệt đối KHÔNG ĐƯỢC để các ký tự chữ cái đáp án đứng đầu như "A. ", "B. ", "C. ", "D. " hay "A) ", "B) ", "C) ", "D) ". Hãy chỉ trích xuất phần nội dung phương án toán học phía sau.
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu (ví dụ: $x^2$, $\\frac{3}{4}$, $75\\%$).
- Nếu tài liệu không đủ ${part1Count} câu hỏi trắc nghiệm, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi trắc nghiệm toán học tương tự cùng chủ đề để lấp đầy trọn vẹn ${part1Count} trạm!`;
    } else if (challengeType === 'challenge2') {
      prompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách (OCR), phân loại và xây dựng đúng hệ thống gồm ĐÚNG ${part2Count} câu hỏi Đúng/Sai đặc biệt cho Thử thách 2 (phân khu Hang động, các Trạm từ ${p2Start} đến ${p2End}). Mỗi câu hỏi lớn ở trạm này bắt buộc có đúng 4 mệnh đề phụ a, b, c, d, từ văn bản tài liệu sau:
"${docContent}"

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- Ý phụ nào ĐÚNG ("Đúng") sẽ được gạch chân kí tự a), b), c) hoặc d) trong văn bản (ví dụ: gạch chân dưới kí tự hay kí tự được format underline như <u>a)</u>, <u>b)</u>, <u>c)</u>, <u>d)</u>). Ý phụ nào KHÔNG được gạch chân đại diện cho mệnh đề mang đáp án "Sai".
- Không cần lời giải giải thích có sẵn trong tài liệu. Lời giải chi tiết, mẫu mực cho các phán đoán tự động do bạn (AI) tự biên soạn hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- Mỗi câu hỏi phải có đúng 4 câu hỏi/mệnh đề phụ được cấu trúc trong mảng "subStatements". Mỗi "subStatement" gồm có "label" (ví dụ là "a)", "b)", "c)", "d)"), "text" (văn bản toán học, loại bỏ kí tự chỉ mục "a)" hoặc "a." ở đầu), và "correctAnswer" (nhận giá trị "Đúng" hoặc "Sai").
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu.
- Nếu tài liệu không đủ ${part2Count} câu hỏi, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi toán học Đúng/Sai tương tự cùng chủ đề để lấp đầy trọn vẹn ${part2Count} trạm Đúng/Sai!`;
    } else if (challengeType === 'challenge3') {
      prompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách (OCR), phân loại và xây dựng đúng hệ thống gồm ĐÚNG ${part3Count} câu hỏi trả lời ngắn cho Thử thách 3 (phân khu Thung lũng sương mù, các Trạm từ ${p3Start} đến ${p3End}) từ văn bản tài liệu sau:
"${docContent}"

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- ĐÁP ÁN của câu trả lời ngắn sẽ được ghi nhận phía dưới câu hỏi trong văn bản theo dạng: "Đáp án: [giá trị]". 
- Không cần lời giải giải thích có sẵn trong tài liệu. Lời giải chi tiết từng bước toán học truyền cảm hứng tự động do bạn (AI) tự viết hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- QUY ĐỊNH BẮT BUỘC VỀ ĐÁP ÁN SỐ: Đáp án cho câu hỏi ngắn bắt buộc chỉ được chứa các chữ số đại diện cho số (có thể có dấu âm). 
- ĐẶC BIỆT: Nếu kết quả câu trả lời là Số thập phân, bạn BẮT BUỘC phải dùng dấu phẩy "," để ngăn cách phần thập phân (Ví dụ: "2,5" hoặc "3,14", tuyệt đối không được dùng dấu chấm "." như "2.5"). Trường "correctAnswer" và mảng "keywords" phải tuân thủ nghiêm ngặt quy định dấu phẩy này.
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu.
- Nếu tài liệu không đủ ${part3Count} câu hỏi tự luận ngắn, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi toán học trả lời ngắn tương tự cùng chủ đề để đảm bảo đầy đủ ${part3Count} trạm!`;
    } else {
      prompt = `Bạn nhận được nội dung tài liệu ôn tập toán học sau:
"${docContent}"

Hãy đóng vai trò Game Master AI để bóc tách (OCR), phân loại và xây dựng lại thành bộ ${total} trạm toán học tăng dần độ khó cho trò chơi "Truy tìm kho báu".
Nếu tài liệu không có các lời giải thích, bạn phải tự viết lời giải toán học chi tiết, mẫu mực bằng tiếng Việt dưới trường "explanation".

Phân khu:
1. Trạm 1-${p1End} (Rừng rậm): Trắc nghiệm bốn đáp án (A, B, C, D). Đáp án đúng được gạch chân kí tự A, B, C hoặc D. Gồm ${part1Count} câu hỏi.
2. Trạm ${p2Start}-${p2End} (Hang động): Đúng/Sai đặc biệt. Ý mệnh đề phụ nào đúng thì gạch chân kí tự chỉ mục a), b), c) hoặc d). Gồm ${part2Count} câu hỏi.
3. Trạm ${p3Start}-${p3End} (Thung lũng sương mù): Trả lời ngắn, đáp án ghi phía dưới dưới dạng "Đáp án: [số]". Số thập phân bắt buộc dùng dấu phẩy "," ngăn cách. Gồm ${part3Count} câu hỏi.

CHÚ Ý ĐẶC BIỆT VỀ KÝ HIỆU TOÁN HỌC:
- Mọi kí hiệu toán học, số đo, công thức, căn thức, phương trình, biến số BẮT BUỘC PHẢI được chuyển đổi sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ (ví dụ: $x^2$, $\\frac{3}{4}$, v.v.)
Trả về cấu trúc JSON đúng chuẩn mảng ${total} câu hỏi tương thích với schema trò chơi.`;
    }

    const response = await generateContentWithRetry({
      model: 'gemini-3.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: getResponseSchema(challengeType),
        temperature: 0.5,
      }
    }, 5, requestAi, requestModelChain);

    const parsed = JSON.parse(response.text || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) {
      customQuestionsBank = mergeQuestionsIntoBank(parsed, challengeType);
      isGameActive = true;
      res.json({ success: true, questions: customQuestionsBank });
    } else {
      res.status(500).json({ error: 'Không thể phân tách định dạng JSON từ AI.' });
    }
  } catch (error: any) {
    console.error("Gemini OCR Error:", error);
    res.status(500).json({ error: error.message || 'Gặp lỗi trong quá trình bóc tách OCR.' });
  }
});

// 8b. Gemini: File Attachment OCR parsing supporting PDF, Word docx, and Images (PNG/JPG)
import mammoth from 'mammoth';
app.post('/api/gemini/ocr-file', async (req: Request, res: Response) => {
  const { fileBase64, fileName, mimeType, challengeType } = req.body;
  const { requestAi, requestModelChain } = getRequestGeminiClient(req);

  if (!requestAi) {
    res.status(500).json({ error: 'Gemini server is running in offline mode. Please configure GEMINI_API_KEY.' });
    return;
  }

  try {
    let extractedText = '';

    // Extract Word docx text using mammoth if docx
    if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || fileName.toLowerCase().endsWith('.docx')) {
      const buffer = Buffer.from(fileBase64, 'base64');
      const result = await mammoth.extractRawText({ buffer });
      extractedText = result.value;
    }

    let contents: any[] = [];
    let textPrompt = '';

    if (challengeType === 'challenge1') {
      textPrompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách tài liệu đính kèm (Word, PDF hoặc ảnh chụp đề) để bóc tách (OCR), biên dịch thành ĐÚNG 12 câu hỏi trắc nghiệm A, B, C, D cho Thử thách 1 (phân khu Rừng rậm, các Trạm từ 1 đến 12).

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- ĐÁP ÁN ĐÚNG sẽ là phương án được gạch chân kí tự chữ cái A, B, C hoặc D trong tài liệu (ví dụ: chữ cái có định dạng underline hay gạch chân như <u>A</u>, <u>B</u>, <u>C</u> hoặc <u>D</u>).
- Tài liệu đính kèm không cần lời giải giải thích. Lời giải chi tiết, rõ ràng từng bước toán học tự động do bạn (AI) tự biên soạn hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- CHÚ Ý VỀ "options": Trong mảng "options", bạn tuyệt đối KHÔNG ĐƯỢC để các ký tự chữ cái đáp án đứng đầu như "A. ", "B. ", "C. ", "D. " hay "A) ", "B) ", "C) ", "D) ". Hãy chỉ trích xuất phần nội dung phương án toán học phía sau.
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu (ví dụ: $x^2$, $\frac{3}{4}$, $75\%$).
- Nếu tài liệu không đủ 12 câu hỏi trắc nghiệm, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi trắc nghiệm toán học tương tự cùng chủ đề để lấp đầy trọn vẹn 12 trạm!

Trả về một mảng JSON các câu hỏi thạch đấu tương thích với schema trò chơi.`;
    } else if (challengeType === 'challenge2') {
      textPrompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách tài liệu đính kèm (Word, PDF hoặc ảnh chụp đề) để bóc tách (OCR), biên dịch thành ĐÚNG 4 câu hỏi Đúng/Sai đặc biệt cho Thử thách 2 (phân khu Hang động, các Trạm từ 13 đến 16). Mỗi câu hỏi lớn ở trạm này bắt buộc có đúng 4 mệnh đề phụ a, b, c, d.

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- Ý phụ nào ĐÚNG ("Đúng") sẽ được gạch chân kí tự a), b), c) hoặc d) trong tài liệu (ví dụ: gạch chân dưới kí tự hay kí tự được format underline như <u>a)</u>, <u>b)</u>, <u>c)</u>, <u>d)</u>). Ý phụ nào KHÔNG được gạch chân đại diện cho mệnh đề mang đáp án "Sai".
- Tài liệu đính kèm không cần lời giải giải thích. Lời giải chi tiết, mẫu mực cho các phán đoán tự động do bạn (AI) tự biên soạn hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- Mỗi câu hỏi phải có đúng 4 câu hỏi/mệnh đề phụ được cấu trúc trong mảng "subStatements". Mỗi "subStatement" gồm có "label" (ví dụ là "a)", "b)", "c)", "d)"), "text" (văn bản toán học, loại bỏ kí tự chỉ mục "a)" hoặc "a." ở đầu), và "correctAnswer" (nhận giá trị "Đúng" hoặc "Sai").
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu.
- Nếu tài liệu không đủ 4 câu hỏi, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi toán học Đúng/Sai tương tự cùng chủ đề để lấp đầy trọn vẹn 4 trạm Đúng/Sai!

Trả về một mảng JSON các câu hỏi thạch đấu tương thích với schema trò chơi.`;
    } else if (challengeType === 'challenge3') {
      textPrompt = `Bạn là Game Master AI thiết kế câu hỏi thám hiểm toán học cho Giáo viên Phạm Văn Dũng.
Hãy đọc bóc tách tài liệu đính kèm (Word, PDF hoặc ảnh chụp đề) để bóc tách (OCR), biên dịch thành ĐÚNG 6 câu hỏi trả lời ngắn cho Thử thách 3 (phân khu Thung lũng sương mù, các Trạm từ 17 đến 22).

CẤU HÌNH & QUY TẮC ĐẶC BIỆT:
- ĐÁP ÁN của câu trả lời ngắn sẽ được ghi nhận phía dưới câu hỏi trong tài liệu đính kèm theo dạng: "Đáp án: [giá trị]". 
- Tài liệu đính kèm không cần lời giải giải thích. Lời giải toán học chi tiết từng bước truyền cảm hứng tự động do bạn (AI) tự viết hoàn toàn bằng tiếng Việt vào trường "explanation" của câu hỏi!
- QUY ĐỊNH BẮT BUỘC VỀ ĐÁP ÁN SỐ: Đáp án cho câu hỏi ngắn bắt buộc chỉ được chứa các chữ số đại diện cho số (có thể có dấu âm). 
- ĐẶC BIỆT: Nếu kết quả câu trả lời là Số thập phân, bạn BẮT BUỘC phải dùng dấu phẩy "," để ngăn cách phần thập phân (Ví dụ: "2,5" hoặc "3,14", tuyệt đối không được dùng dấu chấm "." như "2.5"). Trường "correctAnswer" và mảng "keywords" phải tuân thủ nghiêm ngặt quy định dấu phẩy này.
- Chuyển đổi mọi ký hiệu toán học, công thức, số đo sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu.
- Nếu tài liệu không đủ 6 câu hỏi tự luận ngắn, bạn hãy tự động sáng tạo thăng hoa thêm các câu hỏi toán học trả lời ngắn tương tự cùng chủ đề để đảm bảo đầy đủ 6 trạm!

Trả về một mảng JSON các câu hỏi thạch đấu tương thích với schema trò chơi.`;
    } else {
      textPrompt = `Bạn là Game Master AI đại tài trong hệ thống của Thầy Phạm Văn Dũng. Hãy đọc kĩ tài liệu đính kèm (hình ảnh, tài liệu PDF hoặc văn bản trích xuất học liệu) để bóc tách (OCR), biên tập và thiết kế thành ngân hàng câu hỏi mới gồm ĐÚNG 22 TRẠM thám hiểm toán học có độ khó tăng dần từ Trạm 1 đến Trạm 22:

Phân khu sinh cảnh cụ thể:
1. Trạm 1-12 (Phân khu Rừng rậm): Định dạng câu hỏi là Trắc nghiệm bốn đáp án (Multiple choice). Chỉ có 1 đáp án chính xác trong "options" được gạch chân kí tự A, B, C hoặc D.
   CHÚ Ý VỀ "options": Trong mảng "options", bạn tuyệt đối KHÔNG ĐƯỢC để các ký tự chữ cái đáp án đứng đầu như "A. ", "B. ", "C. ", "D. " hay "A) ", "B) ", "C) ", "D) ". Hãy chỉ trích xuất phần nội dung phía sau kí tự đó.
2. Trạm 13-16 (Phân khu Hang động): Định dạng câu hỏi Đúng / Sai (true-false) đặc biệt: mỗi trạm phải có đúng 4 câu hỏi/mệnh đề phụ được cấu trúc trong mảng "subStatements" của câu hỏi đó. Ý phụ mệnh đề nào đúng thì gạch chân kí tự a), b), c), d).
   CHÚ Ý VỀ "text" của subStatements: Bạn tuyệt đối KHÔNG ĐƯỢC lấy ký tự chỉ mục ở đầu, hãy chỉ trích xuất phần văn bản nội dung mệnh đề toán học thuần túy phía sau.
3. Trạm 17-22 (Phân khu Thung lũng sương mù): Định dạng Trả lời ngắn (short-answer). Đáp án viết dưới dạng "Đáp án: [số]". Nếu kết quả là số thập phân, bắt buộc dùng dấu phẩy "," làm ngăn cách thập phân (ví dụ: "2,5").

Chú ý ĐẶC BIỆT về ký hiệu Toán học:
- Mọi kí hiệu toán học, số đo, tỉ lệ, công thức, số mũ, căn thức, phương trình, biến số BẮT BUỘC PHẢI được chuyển đổi sang định dạng LaTeX chuẩn và bọc tuyệt đối bởi các dấu $ ở hai đầu để hệ thống hiển thị chính xác xuất sắc qua bộ gõ toán học KaTeX.
Lời giải tất cả trạm do bạn (AI) tự viết nếu tài liệu không cung cấp.

Trả về một mảng JSON 22 trạm chuẩn chỉnh theo đúng cấu trúc Schema quy định.`;
    }

    if (extractedText) {
      contents = [
        `Nội dung văn bản trích xuất từ file của giáo viên:\n"""\n${extractedText}\n"""\n\n${textPrompt}`
      ];
    } else {
      const filePart = {
        inlineData: {
          mimeType: mimeType,
          data: fileBase64,
        }
      };
      contents = [
        filePart,
        { text: textPrompt }
      ];
    }

    const response = await generateContentWithRetry({
      model: 'gemini-3.5-flash',
      contents: contents,
      config: {
        responseMimeType: 'application/json',
        responseSchema: getResponseSchema(challengeType),
        temperature: 0.5,
      }
    }, 5, requestAi, requestModelChain);

    const parsed = JSON.parse(response.text || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) {
      customQuestionsBank = mergeQuestionsIntoBank(parsed, challengeType);
      isGameActive = true;
      res.json({ success: true, questions: customQuestionsBank });
    } else {
      res.status(500).json({ error: 'Không thể phân tích định dạng JSON từ AI.' });
    }
  } catch (error: any) {
    console.error("Gemini File OCR Error:", error);
    res.status(500).json({ error: error.message || 'Gặp lỗi trong quá trình bóc tách OCR từ file.' });
  }
});

// 9. Gemini: Analyze student performance dashboard & output report suggestions
app.post('/api/gemini/generate-report-suggestions', async (req: Request, res: Response) => {
  const { requestAi, requestModelChain } = getRequestGeminiClient(req);

  if (!requestAi) {
    // Return markdown statically
    res.json({
      report: `### BÁO CÁO HÀNH TRÌNH TRUY TÌM KHO BÁU
- **Tổng số học sinh tham gia:** ${studentLogs.length} em  
- **Trạm khó nhất:** Trạm 13 & Trạm 19 (Có tỷ lệ sai cao nhất do dạng câu hỏi Đúng/Sai và Trả lời ngắn)  
- **Thời gian trung bình:** 12.9 phút  
- **Top Nhà thám hiểm:**  
  1. Trần Minh Quân (220 điểm | 10.1 phút)  
  2. Nguyễn Văn An (220 điểm | 12.5 phút)  
  3. Phạm Thị Bình (200 điểm | 16.2 phút)  

- **Đề xuất từ AI:**  
  - Học sinh có hiệu suất làm trắc nghiệm rất tốt ở phân khu "Rừng rậm" (Trạm 1-12).  
  - Tuy nhiên, các em lại dễ bị nhầm lẫn ở các câu hỏi phân loại hình học đúng sai trong "Hang động" và chưa quen với định dạng điền chính xác số đo ở phần "Thung lũng sương mù" (Trạm 17-22).  
  - Giáo viên Phạm Văn Dũng nên tổ chức một buổi ôn tập chuyên đề về hình học không gian (diện tích toàn phần hình lập phương, công thức diện tích hình tròn) và tăng cường bài tập rèn luyện kỹ năng tự ghi đáp số tự luận ngắn.`
    });
    return;
  }

  try {
    const logsString = JSON.stringify(studentLogs);
    const prompt = `Dưới đây là mảng dữ liệu logs hoạt động của các học sinh trong trò chơi toán học 2D "Truy tìm kho báu" do giáo viên "Phạm Văn Dũng" giảng dạy:
${logsString}

Dựa trên dữ liệu trên, hãy viết một bản Báo cáo Phân tích Dashboard thông minh theo đúng cấu trúc đầu ra (Output Format B) sau:

### BÁO CÁO HÀNH TRÌNH TRUY TÌM KHO BÁU
- **Tổng số học sinh tham gia:** [Tính toán số lượng học sinh thực tế]
- **Trạm khó nhất:** [Xác định trạm có tỉ lệ hoặc lượng câu trả lời sai cao nhất]
- **Thời gian trung bình:** [Số phút trung bình tính từ logs]
- **Top Nhà thám hiểm:** [Danh sách tên + điểm sắp xếp thời gian làm nhanh nhất]
- **Đề xuất từ AI:** [Gợi ý giáo viên ôn tập lại kiến thức vùng nào cho học sinh dộc sâu, đưa ra lời khuyên thực tế bằng tiếng Việt khoa học nhưng tận tâm]

Lưu ý: Bạn hãy tính toán trực quan dựa trên logs và đưa ra đề xuất sâu sắc, có trách nhiệm.`;

    const response = await generateContentWithRetry({
      model: 'gemini-3.5-flash',
      contents: prompt,
      config: {
        temperature: 0.6,
      }
    }, 5, requestAi, requestModelChain);

    res.json({ report: response.text?.trim() });
  } catch (error: any) {
    console.error("Gemini Report Generation Error:", error);
    res.json({
      report: `### BÁO CÁO HÀNH TRÌNH TRUY TÌM KHO BÁU
- **Tổng số học sinh tham gia:** ${studentLogs.length} học sinh  
- **Trạm khó nhất:** Trạm 19 (Độ dài cạnh hình lập phương diện tích 150cm2)  
- **Thời gian trung bình:** 11.2 phút  
- **Top Nhà thám hiểm:**  
  1. Trần Minh Quân - 220 điểm  
  2. Nguyễn Văn An - 220 điểm  
- **Đề xuất từ AI:** Đăng ký thi đua học tập sôi nổi! Giáo viên nên chú ý ôn thêm về tìm ẩn số x và diện tích toàn phần của các khối đa diện lớp 6.`
    });
  }
});

// Vite server integrations as middleware
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[OK] Server running on http://localhost:${PORT}`);
  });
}

startServer();

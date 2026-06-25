import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  Trophy, 
  Settings, 
  Users, 
  HelpCircle, 
  Sparkles, 
  MapPin, 
  Tv2, 
  ShieldCheck, 
  Lock, 
  BookOpen, 
  RefreshCw 
} from 'lucide-react';
import StudentAdventure from './components/StudentAdventure';
import TeacherPanel from './components/TeacherPanel';
import { Question } from './types';

export default function App() {
  const [currentRole, setCurrentRole] = useState<'student' | 'teacher'>('student');
  const [questions, setQuestions] = useState<Question[]>([]);
  const [isGameActive, setIsGameActive] = useState(false);
  const [gameTimeLimit, setGameTimeLimit] = useState<number>(30); // Default to 30 minutes, 0 means unlimited
  const [part1Count, setPart1Count] = useState<number>(12);
  const [part2Count, setPart2Count] = useState<number>(4);
  const [part3Count, setPart3Count] = useState<number>(6);
  const [loading, setLoading] = useState(true);
  const [teacherPass, setTeacherPass] = useState('');
  const [teacherAuthenticated, setTeacherAuthenticated] = useState(false);
  const [authError, setAuthError] = useState('');
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [userApiKey, setUserApiKey] = useState('');
  const [userModel, setUserModel] = useState('gemini-3-flash-preview');

  useEffect(() => {
    const key = localStorage.getItem('gemini_user_api_key') || '';
    const model = localStorage.getItem('gemini_user_model') || 'gemini-3-flash-preview';
    setUserApiKey(key);
    setUserModel(model);
    if (!key) {
      setShowSettingsModal(true);
    }
  }, []);

  const isKeyMandatory = !localStorage.getItem('gemini_user_api_key');

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    if (!userApiKey.trim()) {
      alert("Vui lòng nhập API Key để sử dụng ứng dụng!");
      return;
    }
    localStorage.setItem('gemini_user_api_key', userApiKey.trim());
    localStorage.setItem('gemini_user_model', userModel);
    setShowSettingsModal(false);
  };

  // Settle question template downloads on mount
  const loadQuestions = async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/questions');
      const data = await response.json();
      if (data.questions) {
        setQuestions(data.questions);
      }
      if (typeof data.isGameActive === 'boolean') {
        setIsGameActive(data.isGameActive);
      }
      if (typeof data.gameTimeLimit === 'number') {
        setGameTimeLimit(data.gameTimeLimit);
      }
      if (typeof data.part1Count === 'number') {
        setPart1Count(data.part1Count);
      }
      if (typeof data.part2Count === 'number') {
        setPart2Count(data.part2Count);
      }
      if (typeof data.part3Count === 'number') {
        setPart3Count(data.part3Count);
      }
    } catch (err) {
      console.error("Error loaded questions from custom Express bank fallback:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadQuestions();
  }, []);

  const handleUpdateQuestionsInBank = (newQuestions: Question[]) => {
    setQuestions(newQuestions);
    setIsGameActive(true); // Any new custom questions uploaded / compiled from file instantly activates the game!
    // Sync updated questions to server backend for full persistence and alignment
    fetch('/api/questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questions: newQuestions })
    }).catch(console.error);
    syncGameStatusToBackend(true);
  };

  const syncGameStatusToBackend = async (newActive: boolean) => {
    try {
      const response = await fetch('/api/game-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: newActive })
      });
      const data = await response.json();
      if (data.success) {
        setIsGameActive(newActive);
      }
    } catch (err) {
      console.error("Error syncing game status:", err);
    }
  };

  const syncGameTimeLimitToBackend = async (newLimit: number) => {
    try {
      const response = await fetch('/api/game-time', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeLimit: newLimit })
      });
      const data = await response.json();
      if (data.success) {
        setGameTimeLimit(newLimit);
      }
    } catch (err) {
      console.error("Error syncing game time limit:", err);
    }
  };

  const syncGameConfigToBackend = async (p1: number, p2: number, p3: number) => {
    try {
      const response = await fetch('/api/game-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p1, p2, p3 })
      });
      const data = await response.json();
      if (data.success) {
        setPart1Count(data.part1Count);
        setPart2Count(data.part2Count);
        setPart3Count(data.part3Count);
        if (data.questions) {
          setQuestions(data.questions);
        }
      }
    } catch (err) {
      console.error("Error syncing game config:", err);
    }
  };

  const handleTeacherLogIn = (e: React.FormEvent) => {
    e.preventDefault();
    const customStoredPass = localStorage.getItem('teacher_password');
    const entered = teacherPass.trim();
    
    let isCorrect = false;
    if (customStoredPass) {
      isCorrect = (entered === customStoredPass);
    } else {
      isCorrect = (entered.toUpperCase() === 'DUNGMATH' || entered === '123456');
    }

    if (isCorrect) {
      setTeacherAuthenticated(true);
      setAuthError('');
    } else {
      setAuthError('Mật khẩu quản trị chưa chính xác! Vui lòng liên hệ Thầy Phạm Văn Dũng.');
    }
  };

  return (
    <div className={`min-h-screen font-sans antialiased pb-12 transition-all duration-700 ${
      currentRole === 'student'
        ? 'bg-slate-50 text-slate-900 selection:bg-purple-500'
        : 'bg-slate-50 text-slate-900 selection:bg-emerald-500'
    }`}>
      
      {/* Decorative top ambient flow */}
      <div className="w-full bg-gradient-to-r from-emerald-600 via-teal-700 to-indigo-800 text-white shadow-md">
        <div className="max-w-6xl mx-auto px-4 py-4 flex flex-col sm:flex-row items-center justify-between gap-4">
          
          {/* Logo / Title Brand area */}
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-yellow-400 text-slate-950 flex items-center justify-center rounded-xl shadow-inner font-black text-xl animate-spin-slow">
              ⭐
            </div>
            <div className="text-left">
              <h1 className="text-lg md:text-xl font-display font-black tracking-tight flex items-center gap-1.5 uppercase">
                Truy Tìm Kho Báu Toán Học
                <span className="bg-yellow-400 text-slate-950 text-[10px] font-bold py-0.5 px-2 rounded-full normal-case tracking-normal">2D Game</span>
              </h1>
              <p className="text-[10px] text-emerald-100 font-medium">Hệ Thống Phối Hợp Giáo Dục Trực Tuyến & Master AI Agent</p>
            </div>
          </div>

          {/* Settings & Role switches */}
          <div className="flex items-center gap-4 shrink-0 flex-wrap sm:flex-nowrap">
            {/* AI Custom Config Key Button */}
            <div className="flex flex-col items-end">
              <button
                onClick={() => setShowSettingsModal(true)}
                className="flex items-center gap-1 px-3 py-1.5 bg-yellow-500 hover:bg-yellow-400 text-slate-950 rounded-lg text-xs font-bold transition cursor-pointer shadow-sm"
              >
                <Settings className="w-3.5 h-3.5 text-slate-950" />
                <span>Cấu hình AI</span>
              </button>
              <a 
                href="https://aistudio.google.com/api-keys" 
                target="_blank" 
                rel="noreferrer" 
                className="text-[9px] font-extrabold mt-1 underline animate-pulse tracking-wide"
                style={{ color: '#ff9999' }}
              >
                Lấy API key để sử dụng app
              </a>
            </div>

            {/* Quick Role switches */}
            <div className="flex bg-black/25 relative p-1 rounded-xl border border-white/10 select-none">
              <button
                onClick={() => setCurrentRole('student')}
                className={`flex items-center gap-1.5 py-1.5 px-3 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  currentRole === 'student'
                    ? 'bg-white text-slate-950 shadow font-extrabold'
                    : 'text-white hover:bg-white/10'
                }`}
              >
                <span>🎮 Học Sinh Chơi</span>
              </button>
              <button
                onClick={() => setCurrentRole('teacher')}
                className={`flex items-center gap-1.5 py-1.5 px-3 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  currentRole === 'teacher'
                    ? 'bg-white text-slate-950 shadow font-extrabold'
                    : 'text-white hover:bg-white/10'
                }`}
              >
                <span>🏫 Giáo Viên Quản Trị</span>
              </button>
            </div>
          </div>

        </div>
      </div>

      {loading ? (
        /* Global Fallback Loader spinner */
        <div className="flex flex-col items-center justify-center py-32 gap-3 max-w-sm mx-auto">
          <RefreshCw className="w-10 h-10 animate-spin text-emerald-600" />
          <p className="text-xs text-slate-500 font-mono italic">Đang tải cấu phông ngân hàng 22 trạm toán học từ máy chủ...</p>
        </div>
      ) : (
        /* Dynamic Screen Router */
        <main className="transition duration-150">
          {currentRole === 'student' ? (
            /* Student play screen area */
            <StudentAdventure 
              questions={questions}
              isGameActive={isGameActive}
              gameTimeLimit={gameTimeLimit}
              onGameFinished={(score, state) => {
                console.log("Game finished callback received:", score, state);
              }}
              onRefreshGameStatus={loadQuestions}
            />
          ) : (
            /* Teacher dashboard guard screen or authenticated board */
            <div className="max-w-6xl mx-auto px-4 mt-6">
              {!teacherAuthenticated ? (
                /* Authenticated lock gateway */
                <motion.div
                  initial={{ opacity: 0, y: 15 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="bg-white rounded-2xl border p-8 max-w-md mx-auto shadow-lg text-center mt-12 space-y-6"
                >
                  <div className="w-16 h-16 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto shadow-inner">
                    <Lock className="w-8 h-8" />
                  </div>

                  <div>
                    <h3 className="text-xl font-display font-bold text-slate-950">Xác Minh Danh Tính Giáo Viên</h3>
                    <p className="text-xs text-slate-500 mt-1">
                      Vui lòng nhập mật khẩu quản lý học liệu của <b>Thầy Phạm Văn Dũng</b> để tiếp tục.
                    </p>
                  </div>

                  <form onSubmit={handleTeacherLogIn} className="space-y-4 text-left">
                    <div>
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-1">Mật khẩu giáo viên</label>
                      <input
                        type="password"
                        placeholder="Nhập DUNGMATH hoặc mật khẩu mới của Thầy"
                        value={teacherPass}
                        onChange={(e) => setTeacherPass(e.target.value)}
                        className="w-full border rounded-xl py-2.5 px-4 text-slate-900 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-sm font-semibold"
                        autoFocus
                      />
                    </div>

                    {authError && (
                      <p className="text-red-600 text-xs font-semibold bg-red-50 p-2.5 rounded-lg border border-red-100">
                        {authError}
                      </p>
                    )}

                    <button
                      type="submit"
                      className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold py-3 px-4 rounded-xl text-xs uppercase tracking-wider transition cursor-pointer"
                    >
                      Bảo mộc đăng nhập
                    </button>
                  </form>

                  <div className="pt-4 border-t border-slate-100 text-[10px] text-rose-500 font-bold bg-rose-50 p-2.5 rounded-lg">
                    🔒 Khu vực hạn chế: Chỉ dành riêng cho Giáo viên Phạm Văn Dũng quản trị chuyên môn. Học sinh không được phép truy cập vào mục này.
                  </div>
                </motion.div>
              ) : (
                /* Authenticated Teacher Panel board content */
                <TeacherPanel 
                  questions={questions}
                  isGameActive={isGameActive}
                  gameTimeLimit={gameTimeLimit}
                  part1Count={part1Count}
                  part2Count={part2Count}
                  part3Count={part3Count}
                  onUpdateQuestions={handleUpdateQuestionsInBank}
                  onChangeGameActive={syncGameStatusToBackend}
                  onChangeGameTimeLimit={syncGameTimeLimitToBackend}
                  onChangeGameConfig={syncGameConfigToBackend}
                />
              )}
            </div>
          )}
        </main>
      )}

      {/* settings modal for custom Gemini API Key & Model */}
      <AnimatePresence>
        {showSettingsModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[100] flex items-center justify-center p-4"
            onClick={() => {
              // Only allow closing if a key is already configured
              if (!isKeyMandatory) {
                setShowSettingsModal(false);
              }
            }}
          >
            <motion.div
              initial={{ scale: 0.95, y: 15 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.95, y: 15 }}
              className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full p-6 text-slate-800 space-y-4 text-left relative"
              onClick={(e) => e.stopPropagation()}
            >
              {!isKeyMandatory && (
                <button
                  onClick={() => setShowSettingsModal(false)}
                  className="absolute top-4 right-4 text-slate-400 hover:text-slate-900 font-bold transition text-sm cursor-pointer"
                >
                  ✕
                </button>
              )}

              <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                <Sparkles className="w-5 h-5 text-amber-500 animate-pulse" />
                <h3 className="text-base font-black text-slate-900 uppercase tracking-tight font-sans">Cấu hình AI Studio Key</h3>
              </div>

              {isKeyMandatory && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-[11px] text-red-800 font-bold leading-normal">
                  ⚠️ <b>Yêu cầu thiết lập ban đầu:</b> Bạn cần cài đặt API Key cá nhân từ Google AI Studio để có quyền khởi tạo tài nguyên và kích hoạt đầy đủ các tính năng AI của app.
                </div>
              )}

              <p className="text-slate-500 text-xs font-medium">
                Ứng dụng này sử dụng các mô hình ngôn ngữ lớn từ Google Gemini. Hãy nhập API key của bạn để chạy app bằng hạn mức miễn phí hoặc trả phí riêng của bạn.
              </p>

              <form onSubmit={handleSaveSettings} className="space-y-4">
                {/* Model Cards Selection */}
                <div className="space-y-2">
                  <label className="block text-[10px] font-black uppercase text-slate-500">Chọn dòng model AI</label>
                  <div className="grid grid-cols-1 gap-2">
                    {[
                      {
                        id: 'gemini-3-flash-preview',
                        name: 'Gemini 3 Flash (Khuyên dùng)',
                        desc: 'Tốc độ cực nhanh, nhẹ nhàng, tối ưu hóa chi phí và hiệu năng toán học học sinh.',
                        badge: 'Mặc định'
                      },
                      {
                        id: 'gemini-3-pro-preview',
                        name: 'Gemini 3 Pro',
                        desc: 'Trí tuệ tối đa, giải thích suy luận toán học cực kỳ sâu sắc và chi tiết.',
                        badge: 'Thông minh'
                      },
                      {
                        id: 'gemini-2.5-flash',
                        name: 'Gemini 2.5 Flash',
                        desc: 'Hiệu năng cao, độ trễ thấp, thích hợp cho các tác vụ bóc tách OCR liên tục.',
                        badge: 'Ổn định'
                      }
                    ].map((m) => {
                      const isSelected = userModel === m.id;
                      return (
                        <div
                          key={m.id}
                          onClick={() => setUserModel(m.id)}
                          className={`p-3 border rounded-xl cursor-pointer transition-all flex flex-col justify-between gap-1 text-left ${
                            isSelected
                              ? 'bg-indigo-50/50 border-indigo-500 ring-1 ring-indigo-500'
                              : 'bg-slate-50/60 hover:bg-slate-50 border-slate-200'
                          }`}
                        >
                          <div className="flex justify-between items-center">
                            <span className="text-xs font-bold text-slate-900">{m.name}</span>
                            <span className={`text-[8px] font-extrabold uppercase px-1.5 py-0.5 rounded-full ${
                              isSelected ? 'bg-indigo-600 text-white' : 'bg-slate-200 text-slate-600'
                            }`}>
                              {m.badge}
                            </span>
                          </div>
                          <p className="text-[10px] text-slate-500 font-medium leading-normal">{m.desc}</p>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* API Key input */}
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-black uppercase text-slate-500 font-sans">Google Gemini API Key</label>
                  <input
                    type="password"
                    placeholder="Dán mã khóa AIzaSy... của bạn vào đây"
                    value={userApiKey}
                    onChange={(e) => setUserApiKey(e.target.value)}
                    className="w-full border border-slate-200 rounded-xl py-2 px-3 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-slate-50 text-slate-900"
                    required
                  />
                  <div className="text-[10.5px] text-slate-500 font-medium leading-relaxed bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                    💡 Chưa có key? Truy cập <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noreferrer" className="text-indigo-600 hover:underline font-bold">Google AI Studio</a> (hoàn toàn miễn phí), đăng nhập và chọn <b>"Create API Key"</b> để sao chép mã khóa.
                  </div>
                </div>

                <button
                  type="submit"
                  className="w-full bg-slate-900 hover:bg-slate-800 text-white font-extrabold py-2.5 px-4 rounded-xl text-xs uppercase tracking-wider transition cursor-pointer shadow flex items-center justify-center gap-1.5"
                >
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  Lưu cấu hình và Bắt đầu
                </button>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Shared human footer */}
      <footer className="mt-16 text-center text-[11px] text-slate-400 space-y-1 font-medium select-none">
        <p>© 2026 Bản quyền phân hiệu thuộc về Giáo viên Toán học: <b>Phạm Văn Dũng</b></p>
        <p className="text-slate-300">Vận hành đồng bộ bởi AI Game Master Central Gateway • Server Fullstack Ready</p>
      </footer>

    </div>
  );
}

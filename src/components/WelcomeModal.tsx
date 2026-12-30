/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Sparkles, Mail, Globe, ArrowRight, X } from 'lucide-react';
import { LANGUAGE_PACK, tr } from '../i18n/translations';

interface WelcomeModalProps {
  isOpen: boolean;
  onClose: () => void;
  dontShowAgain: boolean;
  onToggleDontShow: (val: boolean) => void;
  language: string;
  onChangeLanguage: (lang: string) => void;
  accentClasses: {
    bg: string;
    text: string;
    border: string;
    badge: string;
  };
}

export const WelcomeModal: React.FC<WelcomeModalProps> = ({
  isOpen,
  onClose,
  dontShowAgain,
  onToggleDontShow,
  language,
  onChangeLanguage,
  accentClasses,
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center z-50 p-4 select-none">
      <div className="bg-[#141822] border border-white/[0.16] rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95">
        <div className="px-5 py-3.5 bg-[#11141d] border-b border-white/[0.08] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <img src="/nova-logo.png" alt="NOVA" className="w-5 h-5 rounded-md shadow-xs" draggable={false} />
            <span className="text-xs font-semibold text-slate-100 tracking-wide">NOVA Download Manager</span>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-200 hover:bg-white/[0.05] rounded-md transition-colors"
            title={tr(language, 'close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-7 space-y-5 text-center">
          <div className="mx-auto w-16 h-16 rounded-2xl bg-[#1b2230] border border-white/[0.18] flex items-center justify-center shadow-lg">
            <img src="/nova-logo.png" alt="NOVA" className="w-11 h-11 rounded-xl" draggable={false} />
          </div>

          <div className="space-y-2.5">
            <h2 className="text-xl font-bold text-slate-100 tracking-tight">
              {tr(language, 'welcomeTitle')}
            </h2>
            <p className="text-sm text-slate-300 leading-relaxed max-w-md mx-auto">
              {tr(language, 'welcomeBody')}
            </p>
          </div>

          <div className="p-4 rounded-xl bg-[#0d1016] border border-white/[0.08] space-y-2 text-xs">
            <div className="font-semibold text-slate-100 flex items-center justify-center gap-1.5">
              <Sparkles className={`w-3.5 h-3.5 ${accentClasses.text}`} />
              <span>{tr(language, 'developedBy').replace(/\.$/, '')}</span>
            </div>
            <div className="text-slate-400 flex items-center justify-center gap-1.5 flex-wrap">
              <span>{tr(language, 'needHelp')}</span>
              <a
                href="mailto:artyasif19@gmail.com"
                className="inline-flex items-center gap-1 font-mono font-semibold text-slate-100 hover:underline"
              >
                <Mail className={`w-3 h-3 ${accentClasses.text}`} />
                <span>artyasif19@gmail.com</span>
              </a>
            </div>
          </div>

          <div className="flex items-center justify-center gap-2 text-xs">
            <Globe className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={language || 'en'}
              onChange={(e) => onChangeLanguage(e.target.value)}
              className="bg-[#0d1016] border border-white/[0.12] rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none"
            >
              {LANGUAGE_PACK.map((lang) => (
                <option key={lang.code} value={lang.code} className="bg-slate-900 text-slate-100">
                  {lang.nativeName} — {lang.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="px-6 py-3.5 bg-[#11141d] border-t border-white/[0.08] flex items-center justify-between gap-4">
          <label className="flex items-center gap-2 text-xs text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => onToggleDontShow(e.target.checked)}
              className="rounded border-white/20 bg-slate-800 text-cyan-500 cursor-pointer"
            />
            <span>{tr(language, 'dontShowWelcome')}</span>
          </label>

          <button
            onClick={onClose}
            className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-bold ${accentClasses.bg} text-slate-950 shadow-md hover:brightness-110 transition-all shrink-0`}
          >
            <span>{tr(language, 'getStarted')}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

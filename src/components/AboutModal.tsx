/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { X, Mail, Check, Copy, Sparkles } from 'lucide-react';
import { tr } from '../i18n/translations';

interface AboutModalProps {
  isOpen: boolean;
  onClose: () => void;
  accentClasses: {
    bg: string;
    text: string;
    border: string;
    badge: string;
  };
  language?: string;
}

export const AboutModal: React.FC<AboutModalProps> = ({
  isOpen,
  onClose,
  accentClasses,
  language,
}) => {
  const [copied, setCopied] = useState(false);

  if (!isOpen) return null;

  const copyEmail = () => {
    navigator.clipboard?.writeText('artyasif19@gmail.com').then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center z-50 p-4 select-none">
      <div className="bg-[#141822] border border-white/[0.12] rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95">
        {/* Header */}
        <div className="px-5 py-3.5 bg-[#11141d] border-b border-white/[0.08] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <img src="/nova-logo.png" alt="NOVA" className="w-5 h-5 rounded-md shadow-xs" draggable={false} />
            <h3 className="text-sm font-semibold text-slate-100">{tr(language, 'aboutTitle')}</h3>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-200 hover:bg-white/[0.05] rounded transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 space-y-5 text-xs text-slate-200 text-center">
          <div className="flex flex-col items-center gap-3">
            <div className="w-16 h-16 rounded-2xl bg-[#1b2230] border border-white/[0.16] flex items-center justify-center shadow-lg">
              <img src="/nova-logo.png" alt="NOVA" className="w-11 h-11 rounded-xl" draggable={false} />
            </div>
            <div>
              <h4 className="text-base font-bold text-slate-100 tracking-tight">NOVA Download Manager</h4>
              <p className="text-xs font-medium text-slate-300 mt-1.5 flex items-center justify-center gap-1.5">
                <Sparkles className={`w-3.5 h-3.5 ${accentClasses.text}`} />
                <span>{tr(language, 'developedBy')}</span>
              </p>
            </div>
          </div>

          <div className="p-4 bg-[#0d1016] border border-white/[0.08] rounded-xl space-y-2.5">
            <p className="text-xs text-slate-400">
              {tr(language, 'forSupport')}
            </p>
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <a
                href="mailto:artyasif19@gmail.com"
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.12] text-slate-100 font-mono text-xs transition-all"
              >
                <Mail className={`w-3.5 h-3.5 ${accentClasses.text}`} />
                <span>artyasif19@gmail.com</span>
              </a>
              <button
                type="button"
                onClick={copyEmail}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] text-slate-200 text-xs transition-all"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-slate-400" />}
                <span>{copied ? tr(language, 'copied') : tr(language, 'copyEmail')}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-[#11141d] border-t border-white/[0.08] flex items-center justify-between text-[11px] text-slate-400 font-mono">
          <span>NOVA Download Manager</span>
          <button
            onClick={onClose}
            className={`px-4 py-1.5 text-xs font-semibold ${accentClasses.bg} text-slate-950 rounded-md transition-all hover:brightness-110`}
          >
            {tr(language, 'close')}
          </button>
        </div>
      </div>
    </div>
  );
};

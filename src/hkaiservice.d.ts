declare module 'hkaiservice/hk.js';
declare module 'hkaiservice/css';

interface Window {
  HK?: {
    setChatOpen: (open: boolean) => void;
    collapseSheet: () => void;
    scrollChatToEnd: () => void;
    toast: (message: string) => void;
  };
}

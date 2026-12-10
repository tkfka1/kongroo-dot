import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import 'hkaiservice/css';
import './app.css';
import { App } from './App';

const root = createRoot(document.getElementById('root')!);
// hkaiservice initializes against the rendered shell and composer.
flushSync(() => root.render(<App />));
void import('hkaiservice/hk.js');

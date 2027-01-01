import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/anek-bangla/wdth.css';
import '@fontsource/spline-sans-mono/400.css';
import './style.css';
import { App } from './App.tsx';
import { ErrorBoundary } from './parts/ErrorBoundary.tsx';

createRoot(document.getElementById('root')!).render(<StrictMode><ErrorBoundary resetKey=""><App /></ErrorBoundary></StrictMode>);

import { createRoot } from 'react-dom/client';
import App from './App';
import type { StartupState } from './types';
import './styles.css';

export function mountApp(element: HTMLElement, startup?: StartupState) {
  createRoot(element).render(<App startup={startup} />);
}

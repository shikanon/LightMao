import { createContext, useContext } from 'react';
import type { CloudBootstrap } from '../../../packages/shared/types';

export const AdminContext = createContext<{
  cloud: CloudBootstrap;
  notify: (message: string) => void;
  perform: (work: () => Promise<unknown>, message: string) => Promise<void>;
  refresh: () => Promise<void>;
} | null>(null);
export const useAdmin = () => useContext(AdminContext)!;

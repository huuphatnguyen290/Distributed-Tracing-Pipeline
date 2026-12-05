import { StrictMode } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from './api';
import { Layout } from './components/Layout';
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      // Client errors (bad filter, missing trace) will not fix themselves.
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      refetchOnWindowFocus: false,
    },
  },
});

/** Each page is its own chunk; the shell renders while it loads. */
function page<M extends Record<string, ComponentType>>(load: () => Promise<M>, name: keyof M) {
  return async () => ({ Component: (await load())[name] });
}

const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, lazy: page(() => import('./pages/Overview'), 'OverviewPage') },
      { path: 'traces', lazy: page(() => import('./pages/Traces'), 'TracesPage') },
      {
        path: 'traces/:traceId',
        lazy: page(() => import('./pages/TraceDetail'), 'TraceDetailPage'),
      },
      { path: 'service-map', lazy: page(() => import('./pages/ServiceMap'), 'ServiceMapPage') },
      { path: 'slos', lazy: page(() => import('./pages/Slos'), 'SlosPage') },
      { path: 'incidents', lazy: page(() => import('./pages/Incidents'), 'IncidentsPage') },
      {
        path: 'incidents/:incidentId',
        lazy: page(() => import('./pages/Incidents'), 'IncidentsPage'),
      },
      { path: 'pipeline', lazy: page(() => import('./pages/Pipeline'), 'PipelinePage') },
      { path: 'chaos', lazy: page(() => import('./pages/Chaos'), 'ChaosPage') },
      { path: 'benchmarks', lazy: page(() => import('./pages/Benchmarks'), 'BenchmarksPage') },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);

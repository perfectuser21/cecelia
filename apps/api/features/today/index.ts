import { FeatureManifest } from '../types';

const manifest: FeatureManifest = {
  id: 'today',
  name: 'Today',
  version: '1.0.0',
  source: 'core',
  instances: ['core'],

  navGroups: [
    { id: 'today', label: 'Today', icon: 'CalendarDays', order: 2 },
  ],

  routes: [
    {
      path: '/today',
      component: 'TodayTabbed',
      navItem: {
        label: 'Today', icon: 'CalendarDays', group: 'today',
        children: [
          { path: '/today', label: 'Daily', icon: 'CalendarDays', order: 1 },
          { path: '/today/schedule', label: 'Schedule', icon: 'ListTodo', order: 2 },
        ],
      },
    },
    { path: '/today/schedule', component: 'TodayTabbed' },
    { path: '/today/queue', redirect: '/workbench/tasks' },
    // Redirects from old paths
    { path: '/today/view', redirect: '/today' },
    { path: '/today/tasks', redirect: '/today/schedule' },
    { path: '/today/scheduler', redirect: '/workbench/tasks' },
    // Legacy redirects
    { path: '/scheduler', redirect: '/workbench/tasks' },
  ],

  components: {
    TodayTabbed: () => import('./pages/TodayTabbed'),
  },
};

export default manifest;

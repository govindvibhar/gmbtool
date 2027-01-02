import type { ErrorEvent } from "@sentry/nextjs";

export const sentryOptions = {
  sendDefaultPii: false,
  tracesSampleRate: 0,
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,
  maxBreadcrumbs: 0,
  beforeSend(event: ErrorEvent): ErrorEvent {
    delete event.request;
    delete event.user;
    delete event.breadcrumbs;
    delete event.extra;
    delete event.tags;
    delete event.contexts;
    delete event.message;
    delete event.transaction;
    for (const exception of event.exception?.values ?? []) {
      exception.value = "RankPulse error";
      for (const frame of exception.stacktrace?.frames ?? []) {
        delete frame.vars;
        delete frame.context_line;
        delete frame.pre_context;
        delete frame.post_context;
      }
    }
    return event;
  },
};

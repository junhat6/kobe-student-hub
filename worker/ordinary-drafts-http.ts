import { createReadingHistoryHandler } from './reading-history-http';
import { createBookmarkHandler } from './bookmarks-http';
import { createOwnActivityHandler } from './own-activity-http';
import { createPrivateDraftHandler } from './draft-http';
import { createPrivateProfileHandler } from './profile-http';
import { createPrivatePublicationHandler } from './publication-http';
import { createPrivateOwnPublicationsHandler } from './own-publications-http';
import { createPrivatePublicationStopHandler } from './publication-stops-http';
import { createPrivateLikeHandler } from './likes-http';
import { createCommentHandler } from './comments-http';
import { createQuestionHandler, isQaPath } from './questions-http';
import { createModerationHandler } from './moderation-http';
import { createPublicArticleHandler } from './public-articles-http';
import { createPublicProjectHandler } from './public-projects-http';
import { handleSearch } from './search-http';
import type { SearchBindings } from './search';
import { createAiAssistHandler, type AiAssistBindings } from './ai-assist';
import { AI_ASSIST_PATH } from '../src/shared/ai-assist';
import { createWritingChatHandler } from './writing-chat';
import { WRITING_CHAT_PATH } from '../src/shared/writing-chat';
import { createPublicStudentHandler } from './public-students-http';
import { createPrivateProjectHandler } from './projects-http';
import { createPrivateProjectReportHandler } from './project-reports-http';
import { createPrivateProfileReportHandler } from './profile-reports-http';
import { createMediaHandler } from './media-http';
import { createCardImageHandler } from './card-images';
import { createAiDisclosureHandler } from './ai-disclosures';
import { createProfileAvatarHandler } from './profile-avatars-http';
import { createOrdinaryDiscoveryHandler } from './ordinary-discovery-http';
import { createEditorialReviewHandler } from './editorial-reviews-http';
import { EDITORIAL_REVIEW_RELEASE_ENABLED } from '../src/shared/editorial-review';
import { createTasteSharingHandler, OWN_TASTE_PATH, SHARED_TASTE_PATH } from './taste-sharing-http';
import { TASTE_SHARING_RELEASE_ENABLED } from '../src/shared/agent-release';

/** Ordinary authoring and publication composition. Runtime bindings alone never enable it.
 * The entry also requires the independently reviewed OAuth release gate.
 * Identity, ownership, CSRF, enrollment and final-write checks stay in the shared handler.
 */
export function createOrdinaryDraftHandler(
  db: D1Database,
  origin: string,
  options: {
    enabled?: boolean;
    operatorIds?: readonly string[];
    editorialReviews?: boolean;
    tasteSharing?: boolean;
    mediaBucket?: R2Bucket;
    /** Workers AI と Vectorize。無ければ検索はキーワードだけで答える。 */
    search?: SearchBindings;
    /** AI の書く手伝い（Workers AI と使った量の計測）。AI が無ければ 503 で答える。 */
    aiAssist?: AiAssistBindings;
    waitUntil?: (promise: Promise<unknown>) => void;
  } = {},
  clock: () => number = Date.now,
) {
  if (options.enabled !== true) return async (_request: Request): Promise<Response | null> => null;
  const handlers = [
    createReadingHistoryHandler(db, origin, clock),
    createBookmarkHandler(db, origin, clock),
    createOwnActivityHandler(db, origin, clock),
    createMediaHandler(db, origin, clock, options.mediaBucket),
    createCardImageHandler(db, origin, clock),
    createAiDisclosureHandler(db, origin, clock),
    createOrdinaryDiscoveryHandler(db, origin, clock),
    createPublicStudentHandler(db, origin, clock),
    createPublicArticleHandler(db, origin, clock),
    createPublicProjectHandler(db, origin, clock),
    createPrivateProjectHandler(db, origin, clock),
    createPrivateDraftHandler(db, origin, clock),
    createPrivateProfileHandler(db, origin, clock),
    createPrivatePublicationHandler(db, origin, clock),
    createPrivateOwnPublicationsHandler(db, origin, clock),
    createPrivatePublicationStopHandler(db, origin, clock),
    createPrivateLikeHandler(db, origin, clock),
  ];
  const reports = createModerationHandler(db, origin, options.operatorIds ?? [], clock);
  const projectReports = createPrivateProjectReportHandler(
    db,
    origin,
    options.operatorIds ?? [],
    clock,
    options.mediaBucket,
  );
  const profileReports = createPrivateProfileReportHandler(
    db,
    origin,
    options.operatorIds ?? [],
    clock,
  );
  const avatars = createProfileAvatarHandler(db, origin, clock);
  const comments = createCommentHandler(db, origin, options.operatorIds ?? [], clock);
  const questions = createQuestionHandler(db, origin, options.operatorIds ?? [], clock);
  const editorial = createEditorialReviewHandler(
    db,
    origin,
    {
      enabled: options.editorialReviews ?? EDITORIAL_REVIEW_RELEASE_ENABLED,
      operatorIds: options.operatorIds ?? [],
    },
    clock,
  );
  const taste = createTasteSharingHandler(
    db,
    origin,
    {
      enabled: options.tasteSharing ?? TASTE_SHARING_RELEASE_ENABLED,
      operatorIds: options.operatorIds ?? [],
    },
    clock,
  );
  const aiAssist = createAiAssistHandler(db, origin, options.aiAssist ?? {}, clock);
  const writingChat = createWritingChatHandler(db, origin, options.aiAssist ?? {}, clock);
  return async (request: Request): Promise<Response | null> => {
    const path = new URL(request.url).pathname;
    if (path.startsWith(AI_ASSIST_PATH + '/')) return aiAssist(request);
    if (path === WRITING_CHAT_PATH || path.startsWith(WRITING_CHAT_PATH + '/'))
      return writingChat(request);
    if (path === '/api/search')
      return handleSearch(request, db, origin, options.search ?? {}, options.waitUntil);
    if (path === OWN_TASTE_PATH || path === SHARED_TASTE_PATH) return taste(request);
    if (
      path.startsWith('/api/private/editorial-reviews/') ||
      path.startsWith('/api/private/editorial-draft-reviews/') ||
      path.startsWith('/api/private/editorial-draft-marks/') ||
      path === '/api/private/editorial-taste'
    )
      return editorial(request);
    // Comments (DECISIONS 2026-11-29) own /api/comments, /api/private/comments*,
    // /api/private/comment-notices and /api/private/comment-moderation*.
    if (
      path === '/api/comments' ||
      path.startsWith('/api/comments/') ||
      path.startsWith('/api/private/comment')
    )
      return comments(request);
    // Q&A (DECISIONS 2026-11-30) owns /api/questions*, /api/private/questions*, /api/private/answers/*,
    // /api/private/qa and /api/private/qa-*.
    if (isQaPath(path)) return questions(request);
    if (path.startsWith('/api/private/profile-avatar') || path.startsWith('/api/profile-avatars'))
      return avatars(request);
    // The private profile handler owns /api/private/profile*, so route these first.
    if (
      path.startsWith('/api/private/profile-reports') ||
      path.startsWith('/api/private/profile-moderation')
    )
      return profileReports(request);
    // ProjectStore also owns the broader /api/private/project-* namespace.
    if (
      path.startsWith('/api/private/project-reports') ||
      path.startsWith('/api/private/project-moderation') ||
      path.startsWith('/api/private/moderation-media')
    )
      return projectReports(request);
    for (const handler of handlers) {
      const response = await handler(request);
      if (response) return response;
    }
    // The report client keeps its CSRF-only session response. Configured operator
    // routes still enforce the authenticated actor allowlist on every operation.
    if (
      path.startsWith('/api/private/reports') ||
      path.startsWith('/api/private/notifications') ||
      path === '/api/private/moderation/session' ||
      (options.operatorIds?.length &&
        (path.startsWith('/api/private/moderation/cases') ||
          path.startsWith('/api/private/moderation/notifications')))
    ) {
      return reports(request);
    }
    return null;
  };
}

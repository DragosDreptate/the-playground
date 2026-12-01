import { cache } from "react";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { measureTime } from "@/lib/perf-logger";
import { isSessionAccountNew } from "@/lib/account-trust";
import { signInUrlWithAutoJoin } from "@/lib/auto-join";
import { degradedQuery } from "@/lib/degraded-query";
import { stripProtocol } from "@/lib/url";
import type { Metadata } from "next";
import type { RegistrationWithUser, RegistrationStatus } from "@/domain/models/registration";
import type { CircleNetwork } from "@/domain/models/circle-network";
import {
  prismaCircleRepository,
  prismaMomentRepository,
  prismaRegistrationRepository,
  prismaCircleNetworkRepository,
} from "@/infrastructure/repositories";
import { auth } from "@/infrastructure/auth/auth.config";
import { getCircleBySlug } from "@/domain/usecases/get-circle";
import { getCircleMoments } from "@/domain/usecases/get-circle-moments";
import { CircleViewTracker } from "@/components/circles/circle-view-tracker";
import { CircleMembersDialog } from "@/components/circles/circle-members-dialog";
import { Link } from "@/i18n/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getMomentGradient } from "@/lib/gradient";
import { formatLongDate } from "@/lib/format-date";
import { collapseWhitespace } from "@/lib/text";
import { isUpcomingCancelled, isPastMoment, byStartsAtDesc } from "@/lib/moment-timeline";
import {
  buildSocialMetadata,
  buildUgcIndexing,
  isCircleIndexable,
} from "@/lib/seo";
import { getAppUrl } from "@/lib/app-url";
import { JoinCircleButton } from "@/components/circles/join-circle-button";
import { CollapsibleDescription } from "@/components/moments/collapsible-description";
import { HostLink } from "@/components/circles/host-link";
import { LeaveCircleDialog } from "@/components/circles/leave-circle-dialog";
import { MomentTimelineItem } from "@/components/circles/moment-timeline-item";
import { CircleMomentTabs } from "@/components/circles/circle-moment-tabs";
import { CircleCalendarSubscribeMenu } from "@/components/circles/circle-calendar-subscribe-menu";
import { PaginatedMomentList } from "@/components/circles/paginated-moment-list";
import { DemoBadge } from "@/components/badges/demo-badge";
import { CoverBlock } from "@/components/circles/cover-block";
import { CircleShareButton } from "@/components/circles/circle-share-button";
import { isValidSlug } from "@/lib/slug";
import {
  Globe,
  Lock,
  Users,
  CalendarIcon,
  ChevronRight,
  MapPin,
  ExternalLink,
  Clock,
  Network,
  Tag,
} from "lucide-react";
import { resolveCategoryLabel } from "@/lib/circle-category-helpers";
import { computeMembersMeta, sortCircleOrganizers } from "@/lib/circle-helpers";
import { visibleMembersFor } from "@/domain/models/circle";
import { toUserAvatarInfo } from "@/lib/avatar";
import { MemberAvatarStack } from "@/components/circles/member-avatar-stack";
import { CircleOrganizersList } from "@/components/circles/circle-organizers-list";
import { DEFAULT_TIMEZONE } from "@/domain/models/moment";

export const revalidate = 60;

// Deduplicate DB call between generateMetadata and the page (identique au pattern /m/[slug])
const getCachedCircle = cache(async (slug: string) => {
  try {
    return await getCircleBySlug(slug, { circleRepository: prismaCircleRepository });
  } catch {
    return null;
  }
});

const getCachedMemberCount = cache((circleId: string) =>
  prismaCircleRepository.countMembers(circleId),
);

// ── Helpers ───────────────────────────────────────────────────

// ── Metadata ──────────────────────────────────────────────────

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  try {
    const circle = await getCachedCircle(slug);
    if (!circle) return {};

    const [memberCount, t] = await Promise.all([
      getCachedMemberCount(circle.id),
      getTranslations({ locale, namespace: "Explorer.circleCard" }),
    ]);
    const memberLabel = t("members", { count: memberCount });
    const title = collapseWhitespace(circle.name);
    // Compteur de membres en tête de la description : les clients (WhatsApp,
    // iMessage…) tronquent la preview à ~80–120 chars — placer le social proof
    // avant la description du Circle garantit qu'il reste visible quel que soit
    // le contenu derrière.
    const description = circle.description
      ? `${memberLabel} · ${collapseWhitespace(circle.description)}`
      : memberLabel;

    return {
      title,
      description,
      // Visibilité PRIVÉ ou Communauté de démo → non indexable par les crawlers
      // (robots). Mais l'aperçu social (Open Graph / Twitter + og:image via la
      // convention opengraph-image) reste émis inconditionnellement : un lien
      // privé partagé sur les réseaux doit afficher le même aperçu qu'un Circle
      // public. On découple l'indexation de la génération de l'image de partage
      // (même pattern que /m/[slug]).
      ...buildUgcIndexing(locale, `/circles/${slug}`, isCircleIndexable(circle)),
      ...buildSocialMetadata(title, description),
    };
  } catch {
    return {};
  }
}

// ── Page ──────────────────────────────────────────────────────

export default async function PublicCirclePage({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}) {
  const { slug, locale } = await params;
  if (!isValidSlug(slug)) notFound();

  const [t, tExplorer, tCategory, tNetwork, tCommon, session] =
    await Promise.all([
      getTranslations("Circle"),
      getTranslations("Explorer"),
      getTranslations("CircleCategory"),
      getTranslations("Network"),
      getTranslations("Common"),
      // Session optionnelle — les pages publiques sont accessibles sans auth
      measureTime("circle-page:auth", () => auth()),
    ]);


  // getCachedCircle déduplique la requête avec generateMetadata (React cache)
  const circle = await measureTime("circle-page:circle", () => getCachedCircle(slug));
  if (!circle) notFound();

  // Parallélise les requêtes indépendantes
  const parallelQueries: [
    ReturnType<typeof prismaCircleRepository.findMembersByRole>,
    ReturnType<typeof getCircleMoments>,
    ReturnType<typeof prismaCircleRepository.countMembers>,
    Promise<import("@/domain/models/circle").MembershipStatus | null>,
    ReturnType<typeof prismaCircleRepository.findMembersByRole>,
  ] = [
    prismaCircleRepository.findOrganizers(circle.id),
    // Le Circle est déjà chargé — skipCircleCheck évite un findById redondant
    getCircleMoments(
      circle.id,
      { momentRepository: prismaMomentRepository, circleRepository: prismaCircleRepository },
      { skipCircleCheck: true }
    ),
    getCachedMemberCount(circle.id),
    session?.user?.id
      ? prismaCircleRepository.findMembership(circle.id, session.user.id).then((m) => m?.status ?? null)
      : Promise.resolve(null),
    prismaCircleRepository.findMembersByRole(circle.id, "PLAYER"),
  ];

  const [hosts, allMoments, memberCount, isMemberResult, players] =
    await measureTime("circle-page:data", () => Promise.all(parallelQueries));

  const isMember = isMemberResult === "ACTIVE";
  const isPendingMember = isMemberResult === "PENDING";
  const isOrganizer = session?.user?.id
    ? hosts.some((h) => h.user.id === session.user!.id)
    : false;
  const isConnected = !!session?.user?.id;
  const primaryHosts = hosts.filter((h) => h.role === "HOST");
  const circleOrganizers = sortCircleOrganizers(hosts);
  const categoryLabel = resolveCategoryLabel(circle.category, circle.customCategory, tCategory);
  const anonymousFallback = tCommon("anonymousFallback");
  // PII : l'email des membres n'est sérialisé qu'à l'Organisateur (SEC-11).
  // La pile d'avatars et le dialog reçoivent des membres réduits pour les autres.
  const { visibleAvatars: visibleMemberAvatars, metaText: membersMetaText, metaMobileText: membersMetaMobileText } =
    computeMembersMeta(
      visibleMembersFor(isOrganizer, hosts),
      visibleMembersFor(isOrganizer, players),
      memberCount,
      t,
      anonymousFallback,
    );
  // Membres visibles : connecté + (circle public OU membre/organisateur)
  const canSeeMembers = isConnected && (circle.visibility === "PUBLIC" || isMember || isOrganizer);
  const showJoinButton = isConnected && !isMember && !isPendingMember;
  const showSignInToJoin = !isConnected;
  const showMemberBadge = isMember && !isOrganizer;

  // Un événement annulé encore daté dans le futur reste dans « prochains »
  // (affiché barré), les autres annulés rejoignent l'historique « passés ».
  const now = Date.now();
  const upcomingMoments = allMoments.filter(
    (m) => m.status === "PUBLISHED" || isUpcomingCancelled(m, now)
  );
  // Historique en antichronologique : le plus récent d'abord (les upcoming restent chronologiques).
  const pastMoments = allMoments.filter((m) => isPastMoment(m, now)).sort(byStartsAtDesc);
  // Fetch registration counts + top attendees (avatars) pour TOUS les moments (upcoming + past)
  const allMomentIds = allMoments.map((m) => m.id);
  const [countByMomentId, topAttendeesByMomentId, circleNetworks, membersFirstPage, userStatusByMomentId] =
    await Promise.all([
      degradedQuery(
        prismaRegistrationRepository.findRegisteredCountsByMomentIds(allMomentIds),
        new Map<string, number>(),
        "circle_page:registration_counts",
      ),
      degradedQuery(
        prismaRegistrationRepository.findTopRegistrantsByMomentIds(allMomentIds, 3),
        new Map<string, RegistrationWithUser[]>(),
        "circle_page:top_registrants",
      ),
      degradedQuery(
        prismaCircleNetworkRepository.findNetworksByCircleId(circle.id),
        [] as CircleNetwork[],
        "circle_page:circle_networks",
      ),
      canSeeMembers
        ? degradedQuery(
            prismaCircleRepository.findMembersPaginated(circle.id, {
              offset: 0,
              limit: 20,
              priorityUserId: session?.user?.id ?? null,
            }),
            { members: [], total: 0, hasMore: false },
            "circle_page:members_first_page",
          )
        : Promise.resolve({ members: [], total: 0, hasMore: false }),
      // Statut d'inscription perso par moment (bandeau « en attente / liste d'attente »
      // de la timeline). Vide si non connecté. Joint au Promise.all pour rester parallèle.
      session?.user?.id
        ? degradedQuery(
            prismaRegistrationRepository
              .findByMomentIdsAndUser(allMomentIds, session.user.id)
              .then(
                (regs) =>
                  new Map<string, RegistrationStatus | null>(
                    [...regs].map(([id, reg]) => [id, reg?.status ?? null])
                  )
              ),
            new Map<string, RegistrationStatus | null>(),
            "circle_page:user_registration_status",
          )
        : Promise.resolve(new Map<string, RegistrationStatus | null>()),
    ]);

  // Dialog des membres : email redacté pour les non-Organisateurs (SEC-11).
  const visibleMembers = visibleMembersFor(isOrganizer, membersFirstPage.members);

  const gradient = getMomentGradient(circle.name);

  const appUrl = getAppUrl();
  // Publique et réelle : seule une telle Communauté est indexée et a un flux calendrier.
  const circleIndexable = isCircleIndexable(circle);
  const jsonLd =
    circleIndexable
      ? {
          "@context": "https://schema.org",
          "@type": "Organization",
          name: circle.name,
          ...(circle.description && { description: circle.description }),
          url: `${appUrl}/circles/${circle.slug}`,
          ...(circle.city && { location: { "@type": "Place", name: circle.city } }),
          ...(circle.coverImage && { image: circle.coverImage }),
          ...(circle.website && { sameAs: circle.website }),
        }
      : null;

  return (
    <div className="space-y-8">
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      )}
      <CircleViewTracker
        circleId={circle.id}
        circleSlug={circle.slug}
        circleName={circle.name}
        visibility={circle.visibility}
        memberCount={memberCount}
      />
      {/* Breadcrumb */}
      <div className="text-muted-foreground flex items-center gap-1 text-sm">
        <Link href="/explorer" className="hover:text-foreground transition-colors">
          {tExplorer("title")}
        </Link>
        <ChevronRight className="size-3.5" />
        <span className="text-foreground truncate font-medium">{circle.name}</span>
      </div>

      {/* ── Two-column layout ─────────────────────────────────── */}
      <div className="flex flex-col gap-8 lg:flex-row lg:items-start">

        {/* ─── LEFT column : cover + hosts + stats ────────────── */}
        {/* Sur mobile, le wrapper s'aplatit (max-lg:contents) pour permettre d'intercaler les blocs left/right via order-X */}
        <div className="max-lg:contents lg:flex lg:w-[340px] lg:shrink-0 lg:flex-col lg:gap-4 lg:sticky lg:top-20">

          {/* Groupe 1 — Cover (mobile: order-2, juste après le breadcrumb) */}
          <div className="max-lg:order-2">
            <CoverBlock
              coverImage={circle.coverImage}
              coverImageAttribution={circle.coverImageAttribution}
              gradient={gradient}
              altText={circle.name}
            >
              {circle.isDemo && <DemoBadge label={tExplorer("circleCard.demo")} size="lg" />}
              <CircleShareButton
                url={`${appUrl}/circles/${circle.slug}`}
                ariaLabel={tCommon("share.communityLabel")}
                circleId={circle.id}
                circleSlug={circle.slug}
                circleName={circle.name}
              />
            </CoverBlock>
          </div>

          {/* Groupe 2 — Organisateurs + Stats + CTA (mobile: order-4) */}
          <div className="flex flex-col gap-4 max-lg:order-4">

          {/* Organisateurs — HOST en premier, puis CO_HOSTs triés alphabétiquement */}
          <CircleOrganizersList
            organizers={visibleMembersFor(false, circleOrganizers)}
            linkable={isConnected}
            label={t("detail.hostedBy")}
            anonymousFallback={anonymousFallback}
            contactOrganizer={
              isOrganizer
                ? undefined
                : {
                    circleId: circle.id,
                    senderEmail: session?.user?.email ?? null,
                    signInUrl: isConnected
                      ? null
                      : `/${locale}/auth/sign-in?callbackUrl=/${locale}/circles/${slug}`,
                    accountTooNew: isSessionAccountNew(session),
                  }
            }
          />

          {/* Stats */}
          <div className="flex gap-6 px-1">
            {canSeeMembers ? (
              <CircleMembersDialog
                circleId={circle.id}
                initialMembers={visibleMembers}
                initialTotal={membersFirstPage.total}
                initialHasMore={membersFirstPage.hasMore}
                triggerClassName="group/stat flex cursor-pointer items-baseline gap-2"
              >
                <span className="text-2xl font-bold group-hover/stat:text-primary dark:group-hover/stat:text-[oklch(0.76_0.27_341)] transition-colors">{memberCount}</span>
                <span className="text-muted-foreground text-sm">{t("detail.members")}</span>
              </CircleMembersDialog>
            ) : (
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-bold">{memberCount}</span>
                <span className="text-muted-foreground text-sm">{t("detail.members")}</span>
              </div>
            )}
            <a
              href="#moments"
              className="group/stat flex items-baseline gap-2 border-l pl-6"
            >
              <span className="text-2xl font-bold group-hover/stat:text-primary dark:group-hover/stat:text-[oklch(0.76_0.27_341)] transition-colors">{allMoments.length}</span>
              <span className="text-muted-foreground text-sm">{t("detail.moments")}</span>
            </a>
          </div>

          {/* Séparateur — desktop uniquement */}
          <div className="border-border border-t max-lg:hidden" />

          {/* CTA "Gérer cette communauté" — visible pour les Organisateurs */}
          {isOrganizer && (
            <Button asChild size="sm" className="w-full gap-2">
              <Link href={`/dashboard/circles/${circle.slug}`}>
                <ExternalLink className="size-4" />
                {t("detail.manageCircle")}
              </Link>
            </Button>
          )}

          {/* Bouton Quitter — visible pour les membres non-Organisateurs */}
          {showMemberBadge && (
            <LeaveCircleDialog circleId={circle.id} circleName={circle.name} />
          )}

          {/* Badge en attente — visible quand la demande est en cours de validation */}
          {isPendingMember && (
            <div className="flex w-full items-center justify-center gap-2 rounded-full border border-amber-500/40 bg-amber-500/5 px-4 py-2.5 text-sm font-medium text-amber-500">
              <Clock className="size-4" />
              {t("detail.pendingApproval")}
            </div>
          )}

          {/* Bouton Rejoindre — connecté non-membre (adhésion directe) ou
              visiteur non connecté (lien vers l'auth avec intention ?join=1) */}
          {(showJoinButton || showSignInToJoin) && (
            <JoinCircleButton
              circleId={circle.id}
              requiresApproval={circle.requiresApproval}
              signInUrl={
                showSignInToJoin
                  ? signInUrlWithAutoJoin(locale, `/${locale}/circles/${slug}`)
                  : null
              }
            />
          )}
          </div>
          {/* /Groupe 2 */}
        </div>

        {/* ─── RIGHT column ─────────────────────────────────── */}
        <div className="max-lg:contents lg:flex lg:min-w-0 lg:flex-1 lg:flex-col lg:gap-5">

          {/* Groupe 3 — Pill + Titre + À propos (mobile: order-3) */}
          <div className="flex flex-col gap-5 max-lg:order-3">

          {/* Catégorie (pill) */}
          {categoryLabel && (
            <Badge variant="secondary" className="w-fit gap-1.5 border-border px-3 py-1 text-sm">
              <Tag className="size-4" />
              {categoryLabel}
            </Badge>
          )}

          {/* Titre */}
          <h1 className="text-3xl font-bold tracking-tight lg:text-4xl">
            {circle.name}
          </h1>

          {/* À propos */}
          {circle.description && (
            <div className="space-y-2">
              <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                {t("detail.about")}
              </p>
              <div className="lg:border-primary lg:border-l-2 lg:pl-4">
                <CollapsibleDescription text={circle.description} />
              </div>
            </div>
          )}

          </div>
          {/* /Groupe 3 */}

          {/* Groupe 4 — Meta + Événements (mobile: order-5) */}
          <div className="flex flex-col gap-5 max-lg:order-5">

          {/* Séparateur */}
          <div className="border-border border-t" />

          {/* Meta */}
          <div className="flex flex-col gap-3">

            {/* Membres — avatars + texte clicables si canSeeMembers, sinon statique */}
            {visibleMemberAvatars.length > 0 && (
              <div className="flex items-start gap-3">
                <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                  <Users className="text-primary size-5" />
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                    {t("detail.members")}
                  </p>
                  {canSeeMembers ? (
                    <CircleMembersDialog
                      circleId={circle.id}
                      initialMembers={visibleMembers}
                      initialTotal={membersFirstPage.total}
                      initialHasMore={membersFirstPage.hasMore}
                      triggerClassName="group flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-left"
                    >
                      <MemberAvatarStack
                        members={visibleMemberAvatars}
                        anonymousFallback={anonymousFallback}
                      />
                      <span className="text-sm font-medium group-hover:text-primary dark:group-hover:text-[oklch(0.76_0.27_341)] transition-colors">
                        <span className="lg:hidden">{membersMetaMobileText}</span>
                        <span className="hidden lg:inline">{membersMetaText}</span>
                      </span>
                    </CircleMembersDialog>
                  ) : (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <MemberAvatarStack
                        members={visibleMemberAvatars}
                        anonymousFallback={anonymousFallback}
                      />
                      <span className="text-sm font-medium">
                        <span className="lg:hidden">{membersMetaMobileText}</span>
                        <span className="hidden lg:inline">{membersMetaText}</span>
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Ville */}
            {circle.city && (
              <div className="flex items-center gap-3">
                <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                  <MapPin className="text-primary size-5" />
                </div>
                <div>
                  <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                    {t("form.city")}
                  </p>
                  <p className="text-sm font-medium">{circle.city}</p>
                </div>
              </div>
            )}

            {/* Site web */}
            {circle.website && (
              <div className="flex items-center gap-3">
                <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                  <Globe className="text-primary size-5" />
                </div>
                <div>
                  <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                    {t("form.website")}
                  </p>
                  <a
                    href={circle.website}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm font-medium hover:text-primary dark:hover:text-[oklch(0.76_0.27_341)] transition-colors"
                  >
                    {stripProtocol(circle.website)}
                  </a>
                </div>
              </div>
            )}

            {/* Visibilité */}
            <div className="flex items-center gap-3">
              <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                {circle.visibility === "PUBLIC" ? (
                  <Globe className="text-primary size-5" />
                ) : (
                  <Lock className="text-primary size-5" />
                )}
              </div>
              <div>
                <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                  {t("detail.visibility")}
                </p>
                <p className="text-sm font-medium">
                  {circle.visibility === "PUBLIC"
                    ? t("detail.publicCircle")
                    : t("detail.privateCircle")}
                </p>
              </div>
            </div>

            {/* Créé le */}
            <div className="flex items-center gap-3">
              <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                <CalendarIcon className="text-primary size-5" />
              </div>
              <div>
                <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                  {t("detail.created")}
                </p>
                <p className="text-sm font-medium">
                  {formatLongDate(circle.createdAt, locale, DEFAULT_TIMEZONE)}
                </p>
              </div>
            </div>

            {/* Réseaux */}
            {circleNetworks.map((network) => (
              <div key={network.id} className="flex items-center gap-3">
                <div className="bg-primary/10 flex size-11 shrink-0 items-center justify-center rounded-lg">
                  <Network className="text-primary size-5" />
                </div>
                <div>
                  <p className="text-muted-foreground text-xs font-semibold uppercase tracking-wider">
                    {tNetwork("memberOf")}
                  </p>
                  <Link
                    href={`/networks/${network.slug}`}
                    className="text-sm font-medium hover:text-primary dark:hover:text-[oklch(0.76_0.27_341)] transition-colors"
                  >
                    {network.name}
                  </Link>
                </div>
              </div>
            ))}
          </div>

          {/* Séparateur */}
          <div className="border-border border-t" />

          {/* Moments — toggle + timeline */}
          <div id="moments" className="scroll-mt-24">
          <CircleMomentTabs
            upcomingLabel={t("detail.upcomingMoments")}
            pastLabel={t("detail.pastMoments")}
            upcomingAction={
              circleIndexable ? (
                <CircleCalendarSubscribeMenu
                  circleId={circle.id}
                  circleSlug={circle.slug}
                  circleName={circle.name}
                  appUrl={appUrl}
                />
              ) : undefined
            }
            inlineActionOnMobile
            shortLabels={{
              upcoming: t("detail.upcomingMomentsShort"),
              past: t("detail.pastMomentsShort"),
            }}
            upcomingContent={
              upcomingMoments.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed py-12">
                  <p className="text-muted-foreground text-sm">
                    {t("detail.noUpcomingMoments")}
                  </p>
                </div>
              ) : (
                <PaginatedMomentList>
                  {upcomingMoments.map((moment, i) => (
                    <MomentTimelineItem
                      key={moment.id}
                      moment={moment}
                      circleSlug={circle.slug}
                      registrationCount={countByMomentId.get(moment.id) ?? 0}
                      userRegistrationStatus={userStatusByMomentId.get(moment.id) ?? null}
                      isLast={i === upcomingMoments.length - 1}
                      variant="public"
                      topAttendees={(topAttendeesByMomentId.get(moment.id) ?? []).map((r) => ({ user: toUserAvatarInfo(r.user) }))}
                    />
                  ))}
                </PaginatedMomentList>
              )
            }
            pastContent={
              pastMoments.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed py-12">
                  <p className="text-muted-foreground text-sm">
                    {t("detail.noPastMoments")}
                  </p>
                </div>
              ) : (
                <PaginatedMomentList>
                  {pastMoments.map((moment, i) => (
                    <MomentTimelineItem
                      key={moment.id}
                      moment={moment}
                      circleSlug={circle.slug}
                      registrationCount={countByMomentId.get(moment.id) ?? 0}
                      userRegistrationStatus={userStatusByMomentId.get(moment.id) ?? null}
                      isLast={i === pastMoments.length - 1}
                      variant="public"
                      topAttendees={(topAttendeesByMomentId.get(moment.id) ?? []).map((r) => ({ user: toUserAvatarInfo(r.user) }))}
                    />
                  ))}
                </PaginatedMomentList>
              )
            }
          />
          </div>

          </div>
          {/* /Groupe 4 */}

        </div>
      </div>
    </div>
  );
}

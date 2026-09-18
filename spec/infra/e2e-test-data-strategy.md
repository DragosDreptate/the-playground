# Stratégie de données pour les tests E2E

> **Origine** : le 18/09/2026, la CI est passée au rouge sur une PR ne touchant que la chaîne d'alerte Sentry. Le test `explore.spec.ts` ne trouvait plus aucun événement sur la page Découvrir. Cause réelle : la base `dev`, dont la CI est une copie, n'avait plus un seul événement à venir affichable.
> **Statut** : cadrage, non implémenté. Décisions ouvertes en section 6.
> **Objectif** : la CI ne doit dépendre d'aucune base qui bouge au gré du travail quotidien.

## 1. Comment les données arrivent aujourd'hui

Trois mécanismes se superposent, et c'est leur articulation qui pose problème.

**La CI clone `dev`.** Le job `test-e2e` crée une branche Neon éphémère à chaque exécution, avec `parent: dev` (`.github/workflows/ci.yml`). Les tests tournent donc sur une **copie de la base de développement** prise à l'instant du run. Chaque manipulation locale devient une entrée non déclarée de la CI.

**Le `globalSetup` seede les données de test.** `tests/e2e/global-setup.ts` exécute `pnpm db:seed-test-data` avant la suite, puis génère les états d'authentification. Ce seed est **idempotent** et utilise des **dates relatives** (`daysFromNow`), donc il ne vieillit pas. Tous ses comptes sont en `@test.playground`.

**Le seed démo n'appartient pas à ce chantier.** `db:seed-demo-data` peuple une vitrine de six communautés publiques. Ce sont des **données de production** : `db-seed-demo-data-prod.sh` les injecte dans la branche Neon de prod, et `community-card.tsx:80` leur appose un badge « Démo » visible des visiteurs. Il n'est pas appelé par le `globalSetup`.

⚠️ **À ne surtout pas mélanger avec les tests.** Les tests E2E ne doivent ni dépendre de ces données, ni les produire, ni les modifier : coupler l'outillage de test à une vitrine publique ferait d'un changement de test un changement de production. Si les tests Explorer se sont retrouvés à en dépendre, c'est un accident (voir section 2), pas une conception.

## 2. La contradiction centrale

`excludeTestHostFilter` (`src/infrastructure/db/explorer-filters.ts:15`) retire de l'Explorer **toute communauté dont l'organisateur a un email `@test.playground`**. C'est une protection légitime : elle évite que les données de test polluent la découverte publique, y compris en production où `db:seed-test-data:prod` peut tourner.

Mais les fixtures E2E déclarent :

```ts
/** Circle public pour les tests Explorer (yoga-montmartre) */
PUBLIC_CIRCLE: "yoga-montmartre",
```

Or ce Circle est créé par le seed de test, donc avec un hôte `@test.playground`, donc **il n'apparaît jamais sur l'Explorer**. L'intention du fixture et le filtre se contredisent depuis la centralisation du filtre (13/03/2026), alors que le test existait déjà (22/02/2026).

**Conséquence** : les tests de la page Découvrir n'ont jamais pu s'appuyer sur le jeu de données E2E. Ils dépendaient, sans que ce soit écrit nulle part, des données **démo ou réelles** héritées de `dev`. Tant que `dev` contenait des événements à venir, le filet tenait. Le 18/09, il n'en restait aucun.

Mesure faite ce jour-là sur `dev`, avec la requête exacte du repository :

```
moments publiés à venir : 1
visibles sur l'Explorer  : 0
```

## 3. Les trois défauts à corriger

1. **Dépendance à une base mouvante.** `parent: dev` fait de l'état local une entrée de la CI. Un nettoyage, un test manuel, une suppression, et la CI d'une PR sans rapport tombe.
2. **Angle mort de l'Explorer.** Aucun jeu de données **de test** n'alimente les surfaces publiques, parce que le seul disponible en est exclu par conception. Faute de mieux, les tests se sont rabattus sur ce qui traînait en base.
3. **Couplage accidentel à la production.** La conséquence du point précédent : la vitrine démo, qui est une donnée de production, sert de filet à des tests. Aucun des deux côtés ne le sait, et rien ne le documente.

## 4. Principes de la cible

- **Déterminisme** : à code identique, deux exécutions à deux dates différentes donnent le même résultat. Aucune date absolue dans un seed.
- **Autonomie** : la suite E2E crée tout ce dont elle a besoin. Aucune donnée préexistante n'est supposée.
- **Isolation** : ce que fait une base de travail ne peut pas casser la CI, et la CI ne peut pas écrire dans une base de travail.
- **Pas de régression de protection** : les données de test restent invisibles de l'Explorer public. On ne relâche pas le filtre, on fournit aux tests une donnée qui n'a pas besoin d'être exclue.

## 5. Conception proposée

### 5.1 Repartir d'une base maîtrisée

**D1 tranchée (18/09/2026) : option A, purge puis seed.** La branche Neon reste clonée de `dev`, et le `globalSetup` vide les données avant de seeder. Motif : l'option B déplace le problème de la fraîcheur des données vers celle du schéma, où l'échec serait plus opaque à diagnostiquer.

Les deux options envisagées :

| Option | Principe | Pour | Contre |
|---|---|---|---|
| **A — Purge puis seed** ✅ | Garder `parent: dev` (schéma toujours à jour), mais **vider les données** en tête de `globalSetup` avant de seeder | Aucun changement d'infra, schéma gratuit | Une purge est une opération dangereuse : exige un garde-fou (voir 5.3) |
| **B — Branche de référence** | Faire pointer `parent` sur une branche Neon dédiée, stable et vide de données | Isolation par construction, aucune purge | Le schéma doit y être poussé à chaque migration, sinon la CI casse avec un message obscur |

⚠️ **Conséquence directe à ne pas manquer** : en local, `pnpm test:e2e` pointe sur la base de développement. Une purge sans discernement y effacerait le travail en cours. Le garde-fou de la section 5.3 n'est donc pas une précaution de confort, c'est ce qui rend l'option A acceptable. Tant qu'il n'est pas en place et testé, la purge ne doit pas être branchée.

### 5.2 Un jeu de données de test autonome, qui couvre aussi les surfaces publiques

Le `globalSetup` doit produire **toutes** les données dont la suite a besoin. Aucune donnée de production, démo comprise, n'entre dans ce périmètre.

Le seul manque à combler est une **communauté publique visible de l'Explorer**, portant plusieurs événements à venir. Elle ne peut pas utiliser `@test.playground`, que `excludeTestHostFilter` masque.

**Suffixe dédié, par exemple `@e2e.playground`** (D2 tranchée) :

- il n'est pas exclu de l'Explorer, donc la donnée est visible ;
- il n'est créé que par le `globalSetup`, donc jamais en production, contrairement à `@test.playground` dont une variante `:prod` existe ;
- il ne touche pas `@demo.playground`, qui reste la vitrine de production.

Écartées : réutiliser `@demo.playground` (couple les tests à la production), et rendre `excludeTestHostFilter` conditionnel à l'environnement (la CI cesserait alors de tester le comportement réel de la production).

⚠️ **Vérification obligatoire avant d'implémenter** : passer en revue tous les filtres qui discriminent sur le domaine d'email (`explorer-filters.ts`, l'envoi d'emails via `isDemoEmail`, les gardes d'admin, les crons de score) et décider explicitement, pour chacun, du sort du nouveau suffixe. Un suffixe inconnu des gardes d'envoi d'emails, par exemple, enverrait de vrais emails pendant les tests.

Enfin, aligner le fixture `PUBLIC_CIRCLE`, dont le commentaire annonce aujourd'hui un usage Explorer que le filtre rend impossible.

### 5.3 Garde-fou de purge (si option A)

Une purge de données est la seule opération de ce chantier capable de détruire du travail. Elle doit être **impossible ailleurs que sur une base jetable** :

- refus si l'URL de connexion ne correspond pas à une branche `e2e-*` ;
- refus si `VERCEL_ENV` vaut `production`, symétriquement aux gardes déjà en place pour Resend et Slack ;
- refus si la variable d'environnement d'intention explicite est absente.

Le mode d'échec doit être **fail-closed** : dans le doute, on ne purge pas.

### 5.4 Le seed démo n'est pas touché

Il reste ce qu'il est : une vitrine de production. Ce chantier le laisse strictement en l'état, et supprime la dépendance accidentelle qu'avaient les tests envers lui.

Constat séparé, à traiter ailleurs ou pas du tout : ses dates sont absolues et toutes dépassées (`2026-01-16`, `2026-03-19`…, 32 occurrences), donc la vitrine affiche des événements passés. C'est un **sujet produit**, sans lien avec les tests. Consigné en section 9.

## 6. Décisions ouvertes

- ~~**D1**~~ *(tranchée le 18/09/2026)* : purge puis seed sur une branche clonée de `dev`. Détail et garde-fou en sections 5.1 et 5.3.
- ~~**D2**~~ *(tranchée, section 5.2)* : suffixe dédié aux tests E2E, ni `@test.playground` (exclu de l'Explorer) ni `@demo.playground` (vitrine de production).
- ~~**D3**~~ *(hors périmètre)* : le seed démo n'est pas modifié par ce chantier.

## 7. Ce qui ne change pas

- Le schéma, les modèles et le code applicatif. Ce chantier ne touche que l'outillage de test et les scripts de seed.
- `excludeTestHostFilter` reste en place, inchangé : c'est une protection, pas un obstacle à contourner.
- Les états d'authentification générés par le `globalSetup`, qui fonctionnent.
- La convention de nommage `@test.playground` / `@demo.playground`.

## 8. Validation

Le critère d'acceptation est le suivant : **la suite E2E passe sur une base vide**, sans qu'aucune donnée préexistante ne soit nécessaire. Tant que ce n'est pas vérifié, la dépendance cachée subsiste.

Vérifications attendues :

1. Purge puis exécution complète de la suite, deux fois de suite, avec le même résultat.
2. Exécution après avoir avancé l'horloge de plusieurs mois, pour prouver qu'aucune date n'est absolue. À défaut d'horloge, un test unitaire sur le seed vérifiant qu'aucun événement produit n'est dans le passé.
3. Vérification explicite que l'Explorer affiche au moins un événement après seed, avec la requête du repository et non un comptage approximatif — c'est précisément le contrôle qui manquait.

## 9. Hors périmètre, consigné

- **Le correctif du 18/09** est un pansement daté : trois événements démo ont été injectés dans `dev` (`demo-explorer-10j`, `-20j`, `-31j`) pour débloquer la CI. Ils seront périmés dans un mois et la panne reviendra à l'identique. Ce chantier les rend inutiles.
- **La vitrine démo affiche des événements passés** en production, ses 32 dates étant absolues et dépassées. Sujet produit, indépendant des tests : à arbitrer séparément.
- **La fragilité des locators** de `explore.spec.ts` (`button, [role='tab'], a` filtré puis `.first()`) n'est pas en cause ici, mais reste un sujet distinct.
- **Le test `explore.spec.ts:53`** a montré une page Communauté au `<main>` vide lors d'un échec intermittent. Non diagnostiqué, sans lien établi avec la donnée.

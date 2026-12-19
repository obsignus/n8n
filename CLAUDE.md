# Consignes pour Claude

## Git, CI et livraison

Regle de Jamal (25/10/2026), prioritaire sur le flux par defaut de l'app (worktree, branche
`claude/*`, PR). Copie de ses consignes globales, que les sessions cloud ne chargent pas :
elle doit figurer dans le CLAUDE.md de chaque depot.

- **Trunk-based** : commit sur `main` (depuis un worktree : `git fetch`, rebase si
  `origin/main` a avance, `git push origin HEAD:main`). Pas de PR sauf demande explicite.
  Branche de session supprimee apres fusion.
- **Un go = livre** : un go sur un changement vaut commit + fusion sur `main` + push, en une
  fois. Ne jamais redemander pour le push ni pour la fusion. Sans go : commiter, puis
  demander le go en une question. Une publication (npm, portail des createurs de n8n) reste
  a part : go explicite.
- Une PR qui existe quand meme (session cloud, Dependabot) se fusionne dans le tour du go,
  jamais laissee en attente d'une relance.
- **Valider en local**, pas sur GitHub Actions : `npm test` tourne contre une doublure de
  l'API, sans cle ni reseau, et `npm run lint` applique les regles que n8n verifie. Pas de
  CI sur les pushes ; `ci.yml` se lance a la main (`workflow_dispatch`) avant une release.
  Regrouper les commits avant de pousser.
- **Chaque version publiee a son tag et sa release GitHub** (regle du 22/11/2026). Tag annote
  `X.Y.Z`, sans `v`, pousse par sa ref (`git push origin refs/tags/X.Y.Z`, jamais `--tags`) ;
  le texte de la release reprend l'entree du CHANGELOG mot pour mot : le job `release` de
  `publish.yml` la cree une fois le paquet sur npm. Procedure complete : README, section
  Releasing. Ne pas utiliser `npm run release` en local : il pousse le tag avec le commit et
  ecrit lui-meme les notes de la release.
- **Depot suivi en « Watch → All Activity »** (regle du 10/12/2026).

## Ce depot

- Noeud communautaire n8n officiel de l'API Obsignus : paquet npm
  `@obsignus/n8n-nodes-obsignus`. Ressources File (Time-Stamp, Verify) et Account
  (Get Quota).
- n8n Cloud n'accepte des noeuds communautaires que les imports de sa liste (`n8n-workflow`,
  `crypto`/`node:crypto`, lodash, luxon, zod…) : pas de `zlib`, d'ou `inflate.ts`, le
  decodeur DEFLATE du noeud, teste contre zlib dans `test/inflate.test.js`. Pas de
  `setTimeout` ni de `process` non plus : `sleep` de `n8n-workflow`.
- Jamais de cle live ni d'horodatage live depuis les tests ou un essai : un horodatage live
  consomme un vrai jeton. Un essai reel se fait avec une cle de test (`obs_test_`).
- Textes publics en anglais (README, CHANGELOG, descriptions du noeud et de l'identifiant) :
  guillemets courbes, ni « ... » ni tiret cadratin, orthographe britannique. Aucun prix ; le
  prestataire n'est jamais nomme : « a qualified trust service provider under the EU eIDAS
  regulation » ; « the document does not have to leave your servers » ; un horodatage
  n'est pas une signature. `test/metadata.test.js` en verifie une partie.
- Meme comportement que le serveur MCP (`obsignus/mcp`, `src/tools.js`) : empreinte par
  defaut, PDF horodate sur demande, dossier de preuve rendu tel quel, verification du
  dossier sans le dezipper. Une correction de l'un se reporte sur l'autre.

@AGENTS.md

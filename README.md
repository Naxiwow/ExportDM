# ExportDM — exporte tes DM Discord en visionneuse hors ligne

Plugin **Equicord** (userplugin) qui sauvegarde une conversation Discord entière (DM, groupe, salon) dans une **visionneuse façon Discord qui marche hors ligne** : tous les messages, les images, vidéos, audios, GIF, embeds, réponses, messages transférés, réactions, stickers…

```
Téléchargements\DM_<nom>\
├── index.html   ← ouvre ça dans ton navigateur
├── data.js      ← les messages
└── media\       ← toutes les pièces jointes, téléchargées en local
```

## Ce qu'il fait

- **Rapide** : récupère les messages en parallèle (≈ 60 000 messages en 4-5 min) et télécharge les médias **pendant** que les messages arrivent (16 à la fois).
- **Médias en local** : les liens Discord expirent ~24 h après, donc tout est téléchargé au moment de l'export.
- **Mise à jour** : réexporter une conversation met à jour le dossier existant. Les médias déjà là ne sont pas retéléchargés, et les messages supprimés depuis sont **gardés** (marqués « supprimé »).
- **Plusieurs conversations à la fois** (3 en parallèle).
- **Recherche** par nom, @pseudo ou ID ; tu peux aussi coller l'ID d'un salon.
- **N'ouvre jamais de DM** : seuls les DM ouverts dans ta liste (ou un ID de salon collé) sont exportables.
- Messages supprimés vus par le plugin *MessageLogger* (s'il est activé) ajoutés à l'export.
- Autres formats possibles : TXT, JSON, CSV, Markdown.

La visionneuse a une barre de recherche (avec filtres `from:`, `has:image`, `has:video`, `has:link`, `has:forwarded`…).

## Installation

Il faut une installation d'Equicord **compilée depuis les sources** (les userplugins ne marchent pas avec l'installeur classique).

1. Clone Equicord et installe-le :
   ```
   git clone https://github.com/Equicord/Equicord
   cd Equicord
   pnpm install
   ```
2. Copie le dossier `exportDM` de ce repo dans `Equicord/src/userplugins/` :
   ```
   Equicord/src/userplugins/exportDM/index.tsx
   Equicord/src/userplugins/exportDM/native.ts
   Equicord/src/userplugins/exportDM/styles.css
   Equicord/src/userplugins/exportDM/viewer.html
   ```
3. Compile et injecte :
   ```
   pnpm build
   pnpm inject
   ```
4. **Quitte complètement Discord** (clic droit sur l'icône près de l'horloge → Quitter) puis relance-le.
5. Active **ExportDM** dans Paramètres → Plugins.

Le bouton d'export apparaît en haut à droite de Discord. Le format **HTML** (visionneuse) nécessite l'app Discord desktop (pas la version navigateur).

## Notes

- Une très grosse conversation peut peser plusieurs Go à cause des médias.
- Discord limite le débit : si tu vois des pauses, c'est normal, le plugin attend et reprend tout seul.
- L'utilisation de mods clients est contraire aux conditions d'utilisation de Discord : à tes risques.

## Crédits

Basé sur le plugin ExportDM de Nightcord, largement réécrit (vitesse, visionneuse hors ligne, médias locaux, mise à jour des exports).
Licence : GPL-3.0-or-later, comme Vencord / Equicord.

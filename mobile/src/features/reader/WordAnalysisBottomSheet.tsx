import { verseRefFromDisplayId } from "@davar/shared/contextualRelationships";
import { formatDefinitionMeaningForDisplay } from "@davar/shared/definitionMeanings";
import { instanceSurface } from "@davar/shared/instanceSurface";
import {
  GREEK_RECORDED_REVISION,
  greekLexiconShardPath,
  greekOccurrencesShardPath,
  greekSourceIdentity,
  greekStrongFamily,
} from "@davar/shared/greekBesorah";
import { cleanLexicalText } from "@davar/shared/greekText";
import { structureMappedDefinitions } from "@davar/shared/lexiconAssets";
import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  ToastAndroid,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import BottomSheet, {
  BottomSheetBackdrop,
  BottomSheetScrollView,
  type BottomSheetBackdropProps,
} from "@gorhom/bottom-sheet";
import type { BottomSheetMethods } from "@gorhom/bottom-sheet/lib/typescript/types";
import { router } from "expo-router";

import { getColors, radii, spacing, typography } from "@/src/theme";
import { getNavigationDockContentPadding } from "@/src/constants/navigationDock";
import { useAppStore, type AppState } from "@/src/store/useAppStore";
import { formatVerseRef } from "@davar/shared/formatVerseRef";
import type { DisplayWord } from "@/src/services/scripture";
import {
  stripCantillation,
  stripNikud,
  getPrefixSegments,
  stripMeteg,
  normalizeHebrewDisplay,
  removeMaqafForDisplay,
  removeSofPasukForDisplay,
} from "@/src/utils/hebrew";
import { staticDataRequest } from "@/src/services/api";
import {
  loadLexiconEntryFromStatic,
  loadLexiconInstances,
} from "@/src/services/lexicon";
import { lexiconEntryAssetPath } from "@davar/shared/staticDataPaths";
import { isCurrentLexiconResult } from "@davar/shared/lexiconAssets";
import type { LexiconResponse } from "@/src/types/api";
import { useTranslation } from "@/src/i18n/useTranslation";
import { ContextualRelatedSection } from "./ContextualRelatedSection";
import {
  fetchLexiconEntry,
  fetchPrefixEntry,
  fetchSourceLexiconEntry,
} from "@/src/services/database";
import { getDssCommentaryForLanguage } from "@/src/utils/translationConfig";

type PrefixResponse = {
  id: string;
  main_form?: string;
  type?: string;
  transliteration_en?: string;
  transliteration_es?: string;
  meanings?: Record<string, string[]>;
  forms?: string[];
  notes?: Record<string, string>;
};

type WordAnalysisBottomSheetProps = {
  currentVerseId?: string;
  isBesorah?: boolean;
  hasNavigationDock?: boolean;
  word?:
    | (DisplayWord & {
        meanings?: string[];
        gloss?: string;
        root?: string;
        rootTransliteration?: string;
        rootMeaning?: string;
        instances?: { verse: string; text: string }[];
        strong?: string;
        translit_en?: string;
        translit_es?: string;
        dss_translit_en?: string;
        dss_translit_es?: string;
        dssWord?: string;
        dssStrong?: string;
        dssCommentaryEn?: string;
        dssCommentaryEs?: string;
        dssCommentaryHe?: string;
      })
    | null;
  // Called after the sheet has fully closed and any exit animations have completed
  onClosed?: () => void;
};

type TabType = "masoretic" | "qumran" | "instances";

type StaticDictionaryDefinition = {
  text?: string;
  text_en?: string;
  text_es?: string;
  text_he?: string;
  source?: string;
  review_status?: "approved" | "imported" | "draft" | "blocked";
  license?: string;
  term_language?: "greek" | "hebrew" | "unknown";
  source_file?: string;
  source_row?: string;
  source_url?: string;
  context?: string;
  sense?: string;
  definition_kind?: string;
  order?: number;
};

type StaticCustomDefinition = {
  instance_total?: number;
  surface_instances?: { book?: string; chapter?: number; verse?: number; text?: string }[];
  instances?: { book?: string; chapter?: number; verse?: number; text?: string }[];
  oe_instances?: { book?: string; chapter?: number; verse?: number; text?: string }[];
  strong_number?: string;
  hebrew?: string;
  transliteration_en?: string;
  transliteration_es?: string;
  term_language?: "greek" | "hebrew" | "unknown";
  canonical_strong?: string | null;
  imported_by?: string;
  definitions?: StaticDictionaryDefinition[];
  root?: string;
  root_strong?: string;
  manual_instances?: string[];
  nt_instances?: {
    book?: string;
    chapter?: number;
    verse?: number;
    text?: string;
  }[];
};

const SUFFIX_MORPH_TO_STRONG: Record<string, string> = {
  Sp1cs: "H589",
  Sp1cp: "H587",
  Sp2ms: "H859",
  Sp2fs: "H859",
  Sp2mp: "H859",
  Sp2fp: "H859",
  Sp3ms: "H1931",
  Sp3fs: "H1931",
  Sp3mp: "H1992",
  Sp3fp: "H2007",
};

const resolveStrongNumber = (
  strong?: string,
  morph?: string,
): string | null => {
  if (strong) {
    const parts = strong.split("/").map((part) => part.trim());
    const strongPart = parts.find((part) => /^[HGD]\d+$/.test(part));
    if (strongPart) {
      return strongPart;
    }
  }

  if (!morph) {
    return null;
  }

  const suffixPart = morph
    .split("/")
    .map((part) => part.trim())
    .find((part) => /^Sp\d[cmfp][sp]$/.test(part));

  if (!suffixPart) {
    return null;
  }

  return SUFFIX_MORPH_TO_STRONG[suffixPart] ?? null;
};

type MappedDefinition = {
  text: string;
  source: string;
  language: "en" | "es" | "he";
  review_status?: "approved" | "imported" | "draft" | "blocked";
  license?: string;
  sense?: string;
  definition_kind?: string;
  role?: "short" | "fuller" | "gloss";
};

const mapStaticDefinitions = (
  definitions: StaticDictionaryDefinition[] | undefined,
  language: "en" | "es" | "he",
): MappedDefinition[] => {
  const definitionLanguage = language;
  return (definitions ?? [])
    .map((definition): MappedDefinition | null => {
      const text =
        definitionLanguage === "es"
          ? definition.text_es
          : definitionLanguage === "he"
            ? definition.text_he
            : definition.text_en;
      if (!text) {
        return null;
      }
      return {
        text,
        source: definition.source ?? "static",
        language: definitionLanguage,
        review_status: definition.review_status,
        license: definition.license,
        sense: definition.sense,
        definition_kind: definition.definition_kind,
      };
    })
    .filter((value): value is MappedDefinition => value !== null);
};

type GreekLexiconEntry = {
  strong?: string;
  lemma?: string;
  translit_en?: string;
  translit_es?: string;
  translit_he?: string;
  definitions?: Partial<
    Record<
      "en" | "es" | "he",
      {
        short?: string | null;
        fuller?: string | null;
        source?: string;
        review_status?: "approved" | "imported" | "draft" | "blocked";
        license?: string;
      }
    >
  >;
  occurrences_count?: number;
  instances?: Array<{
    book: string;
    chapter: number;
    verse?: number | null;
    verse_id?: string;
    index: number;
  }>;
};

const toGreekLexiconResponse = (
  entry: GreekLexiconEntry,
  strong: string,
  language: "en" | "es" | "he",
  customEntry?: StaticCustomDefinition,
): LexiconResponse => {
  const localized = entry.definitions?.[language];
  const english = entry.definitions?.en;
  const selected =
    localized && (localized.short || localized.fuller) ? localized : english;
  const merged: LexiconResponse["definitions"] = [
    ...mapStaticDefinitions(customEntry?.definitions, language),
  ];
  if (selected?.short) {
    merged.push({
      language: selected === localized ? language : "en",
      license: selected.license,
      review_status: selected.review_status,
      role: "short",
      source: selected.source ?? "stepbible-tbesg",
      text: cleanLexicalText(selected.short),
    });
  }
  if (selected?.fuller && selected.fuller !== selected.short) {
    merged.push({
      language: selected === localized ? language : "en",
      license: selected.license,
      review_status: selected.review_status,
      role: "fuller",
      source: selected.source ?? "stepbible-tbesg",
      text: cleanLexicalText(selected.fuller),
    });
  }
  const structured = structureMappedDefinitions(merged);
  const surface = instanceSurface({
    instance_total: entry.occurrences_count,
    instances: entry.instances?.map((row) => ({
      book: row.book,
      chapter: row.chapter,
      verse: row.verse ?? undefined,
    })),
  });
  return {
    definitions: structured.gloss,
    full_definition: selected?.fuller
      ? cleanLexicalText(selected.fuller)
      : undefined,
    fuller_definitions:
      structured.fuller.length > 0 ? structured.fuller : undefined,
    gloss: structured.gloss,
    greek: entry.lemma,
    instances: surface.instances,
    lemma: entry.lemma,
    lemma_translit_en: entry.translit_en,
    lemma_translit_es: entry.translit_es,
    lemma_translit_he: entry.translit_he,
    occurrences_count: surface.total,
    senses: structured.senses.length > 0 ? structured.senses : undefined,
    short_meaning: selected?.short
      ? cleanLexicalText(selected.short)
      : undefined,
    source_language: "greek",
    strong_number: entry.strong ?? strong,
    study_definitions:
      structured.study.length > 0 ? structured.study : undefined,
    translit_en: entry.translit_en,
    translit_es: entry.translit_es,
    translit_he: entry.translit_he,
  };
};

const loadGreekOccurrenceInstances = async (
  strong: string,
): Promise<Partial<LexiconResponse> | null> => {
  const family = greekStrongFamily(strong);
  const shard = await staticDataRequest<
    Record<string, { count?: number; references?: GreekLexiconEntry["instances"] }>
  >(greekOccurrencesShardPath(family, GREEK_RECORDED_REVISION));
  const bucket = shard[strong] ?? shard[family];
  if (!bucket) return null;
  const surface = instanceSurface({
    instance_total: bucket.count,
    instances: bucket.references?.map((row) => ({
      book: row.book,
      chapter: row.chapter,
      verse: row.verse ?? undefined,
    })),
  });
  return {
    instances: surface.instances,
    occurrences_count: surface.total,
  };
};

const loadGreekLexiconEntry = async (
  strong: string,
  language: "en" | "es" | "he",
): Promise<LexiconResponse | null> => {
  const revision = GREEK_RECORDED_REVISION;
  try {
    const family = greekStrongFamily(strong);
    const [lexicon, customShard] = await Promise.all([
      staticDataRequest<Record<string, GreekLexiconEntry>>(
        greekLexiconShardPath(family, revision),
      ),
      staticDataRequest<
        Record<string, { definitions?: StaticDictionaryDefinition[] }>
      >(lexiconEntryAssetPath(strong)).catch(
        () =>
          ({}) as Record<
            string,
            { definitions?: StaticDictionaryDefinition[] }
          >,
      ),
    ]);
    const entry = lexicon[strong] ?? lexicon[family];
    if (!entry) return null;
    return toGreekLexiconResponse(
      entry,
      strong,
      language,
      customShard[entry.strong ?? strong] ?? customShard[family],
    );
  } catch {
    const offline = (await fetchSourceLexiconEntry(
      greekSourceIdentity(revision),
      strong,
    )) as GreekLexiconEntry | null;
    const offlineCustom = await fetchLexiconEntry(strong);
    const customEntry: StaticCustomDefinition | undefined = offlineCustom
      ? {
          definitions: (offlineCustom.definitions as Record<string, unknown>[]).reduce<
            StaticDictionaryDefinition[]
          >((definitions, definition) => {
            const text = typeof definition.text === "string" ? definition.text : "";
            const language = String(definition.language ?? "");
            if (!text) return definitions;
            definitions.push({
              ...(language === "es" ? { text_es: text } : {}),
              ...(language === "he" ? { text_he: text } : {}),
              ...(language === "en" ? { text_en: text } : {}),
              source: typeof definition.source === "string" ? definition.source : undefined,
              review_status:
                definition.review_status === "approved" ||
                definition.review_status === "imported" ||
                definition.review_status === "draft" ||
                definition.review_status === "blocked"
                  ? definition.review_status
                  : undefined,
              license: typeof definition.license === "string" ? definition.license : undefined,
            });
            return definitions;
          }, []),
        }
      : undefined;
    return offline
      ? toGreekLexiconResponse(offline, strong, language, customEntry)
      : customEntry
        ? toGreekLexiconResponse(
            { strong, lemma: "", definitions: {} },
            strong,
            language,
            customEntry,
          )
        : null;
  }
};

const loadPrefixEntryFromStatic = async (
  prefixId: string,
): Promise<PrefixResponse | null> => {
  const prefixes = await staticDataRequest<Record<string, PrefixResponse>>(
    "prefixes.json",
  );
  return prefixes[prefixId] ?? null;
};

const createStyles = (
  colors: ReturnType<typeof getColors>,
  hebrewScale: number,
) => {
  const baseHebrewSize = 48 * hebrewScale;
  const baseHebrewLineHeight = 72 * hebrewScale;
  const qumranSize = baseHebrewSize * (1.9 / 1.06);
  const qumranLineHeight = baseHebrewLineHeight * (1.5 / 1.65);

  return StyleSheet.create({
    content: {
      paddingHorizontal: spacing[6],
      paddingTop: spacing[2],
    },
    sheetBackground: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.xl,
      borderTopRightRadius: radii.xl,
    },
    sheetBackgroundDss: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.xl,
      borderTopRightRadius: radii.xl,
      borderWidth: 1,
      borderColor: `${colors.accentCopper}66`,
    },
    sheetHandle: {
      backgroundColor: colors.border,
    },
    headerSection: {
      alignItems: "center",
      marginBottom: spacing[6],
    },
    headerWordPressable: {
      paddingHorizontal: spacing[2],
      paddingVertical: spacing[1],
      borderRadius: radii.md,
    },
    hebrew: {
      fontFamily: typography.families.hebrewScripture,
      fontSize: baseHebrewSize,
      color: colors.textHebrew,
      textAlign: "center",
      writingDirection: "rtl",
      lineHeight: baseHebrewLineHeight,
    },
    hebrewQumran: {
      fontFamily: typography.families.hebrewQumran,
      fontSize: qumranSize,
      lineHeight: qumranLineHeight,
      color: colors.qumranText,
      textDecorationLine: "underline",
    },
    qumranText: {
      color: colors.qumranText,
      textDecorationLine: "underline",
    },
    transliteration: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 2,
      marginTop: spacing[1],
    },
    occurrencesText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.caption,
      color: colors.textSecondary,
      textAlign: "center",
      marginTop: spacing[1],
    },
    toggleContainer: {
      flexDirection: "row",
      alignSelf: "center",
      backgroundColor: colors.background,
      borderRadius: 999,
      padding: 2,
      marginBottom: spacing[6],
      borderWidth: 1,
      borderColor: colors.border,
      gap: 2,
    },
    toggleButton: {
      paddingVertical: spacing[1],
      paddingHorizontal: spacing[3],
      borderRadius: 999,
      alignItems: "center",
    },
    toggleButtonActive: {
      backgroundColor: colors.primary,
    },
    toggleText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.caption - 1,
      color: colors.textSecondary,
      fontWeight: "600",
      textTransform: "uppercase",
      letterSpacing: 0.8,
    },
    toggleTextActive: {
      color: colors.surface,
    },
    secondaryToggleContainer: {
      alignItems: "center",
      marginTop: -spacing[2],
      marginBottom: spacing[6],
    },
    secondaryToggleButton: {
      paddingVertical: spacing[1],
      paddingHorizontal: spacing[3],
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.background,
    },
    secondaryToggleButtonActive: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    secondaryToggleText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.caption - 1,
      color: colors.textSecondary,
      fontWeight: "600",
      textTransform: "uppercase",
      letterSpacing: 0.8,
    },
    secondaryToggleTextActive: {
      color: colors.surface,
    },
    sectionLabel: {
      fontFamily: typography.families.latinUIBold,
      fontSize: typography.sizes.caption,
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 1.5,
      textAlign: "center",
      marginBottom: spacing[3],
    },
    sectionDivider: {
      height: 1,
      backgroundColor: colors.border,
      marginVertical: spacing[6],
    },
    meaningsText: {
      fontFamily: typography.families.latinMeaning,
      fontSize: typography.sizes.h3,
      color: colors.textPrimary,
      textAlign: "center",
      lineHeight: 28,
    },
    meaningsList: {
      alignItems: "center",
      marginBottom: spacing[4],
    },
    meaningsChipRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "center",
      gap: spacing[2],
      marginBottom: spacing[3],
    },
    glossChip: {
      backgroundColor: colors.primaryLight,
      borderRadius: 4,
      paddingHorizontal: 12,
      paddingVertical: 5,
      maxWidth: "100%",
    },
    glossChipText: {
      fontFamily: typography.families.latinUIMedium,
      fontSize: typography.sizes.bodySmall,
      // primaryDarker on primaryLight stays readable in light and dark
      color: colors.primaryDarker,
      textAlign: "center",
      lineHeight: 20,
    },
    senseChip: {
      backgroundColor: colors.surfaceElevated,
      borderRadius: radii.full,
      paddingHorizontal: 10,
      paddingVertical: 4,
      maxWidth: "100%",
    },
    senseChipText: {
      fontFamily: typography.families.latinMeaning,
      fontSize: typography.sizes.bodySmall,
      color: colors.textPrimary,
      textAlign: "center",
      lineHeight: 20,
    },
    meaningsBullet: {
      fontFamily: typography.families.latinMeaning,
      fontSize: typography.sizes.h3,
      color: colors.textPrimary,
      textAlign: "center",
      lineHeight: 28,
      marginBottom: spacing[2],
    },
    rootSection: {
      marginTop: spacing[8],
      alignItems: "center",
    },
    rootHebrew: {
      fontFamily: typography.families.hebrewScripture,
      fontSize: 40 * hebrewScale,
      color: colors.primary,
      textAlign: "center",
      writingDirection: "rtl",
      lineHeight: 56 * hebrewScale,
    },
    rootTransliteration: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 2,
      marginTop: spacing[1],
    },
    rootStrong: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 2,
      marginTop: spacing[1],
    },
    rootMeaning: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.body,
      color: colors.textPrimary,
      textAlign: "center",
      marginTop: spacing[2],
    },
    commentaryText: {
      fontFamily: typography.families.latinMeaning,
      fontSize: typography.sizes.body,
      color: colors.textPrimary,
      textAlign: "center",
      lineHeight: 22,
    },
    instancesContainer: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: spacing[2],
    },
    instancePill: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: spacing[2],
      paddingHorizontal: spacing[3],
      borderRadius: radii.full,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    instancePillPressed: {
      backgroundColor: colors.primaryLight,
      borderColor: colors.primary,
    },
    instanceRef: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.textPrimary,
      fontWeight: "500",
    },
    showMoreButton: {
      paddingVertical: spacing[2],
      paddingHorizontal: spacing[3],
      borderRadius: radii.full,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center",
    },
    showMoreText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.primary,
      fontWeight: "600",
    },
    emptyText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.body,
      color: colors.textSecondary,
      textAlign: "center",
      fontStyle: "italic",
    },
    prefixesSection: {
      marginTop: spacing[6],
      alignItems: "center",
    },
    prefixItem: {
      alignItems: "center",
      marginBottom: spacing[4],
    },
    prefixHebrew: {
      fontFamily: typography.families.hebrewScripture,
      fontSize: 40 * hebrewScale,
      color: colors.textHebrew,
      textAlign: "center",
      writingDirection: "rtl",
      lineHeight: 56 * hebrewScale,
    },
    prefixTransliteration: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.bodySmall,
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 2,
      marginTop: spacing[1],
    },
    prefixMeaning: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.body,
      color: colors.textPrimary,
      textAlign: "center",
      marginTop: spacing[2],
    },
    prefixText: {
      fontFamily: typography.families.latinUI,
      fontSize: typography.sizes.body,
      color: colors.textPrimary,
      textAlign: "center",
      marginTop: spacing[1],
    },
  });
};

// Map of book abbreviations to book IDs
const bookAbbreviations: Record<string, string> = {
  Gen: "genesis",
  Exod: "exodus",
  Ex: "exodus",
  Lev: "leviticus",
  Num: "numbers",
  Deut: "deuteronomy",
  Josh: "joshua",
  Judg: "judges",
  Ruth: "ruth",
  "1Sam": "samuel1",
  "2Sam": "samuel2",
  "1Kgs": "kings1",
  "2Kgs": "kings2",
  "1Chr": "chronicles1",
  "2Chr": "chronicles2",
  Ezra: "ezra",
  Neh: "nehemiah",
  Esth: "esther",
  Job: "job",
  Ps: "psalms",
  Prov: "proverbs",
  Eccl: "ecclesiastes",
  Song: "songofsolomon",
  Isa: "isaiah",
  Jer: "jeremiah",
  Lam: "lamentations",
  Ezek: "ezekiel",
  Dan: "daniel",
  Hos: "hosea",
  Joel: "joel",
  Amos: "amos",
  Obad: "obadiah",
  Jonah: "jonah",
  Mic: "micah",
  Nah: "nahum",
  Hab: "habakkuk",
  Zeph: "zephaniah",
  Hag: "haggai",
  Zech: "zechariah",
  Mal: "malachi",
  Matt: "matthew",
  Mark: "mark",
  Luke: "luke",
  John: "john",
  Acts: "acts",
  Rom: "romans",
  "1Cor": "corinthians1",
  "2Cor": "corinthians2",
  Gal: "galatians",
  Eph: "ephesians",
  Phil: "philippians",
  Col: "colossians",
  "1Thess": "thessalonians1",
  "2Thess": "thessalonians2",
  "1Tim": "timothy1",
  "2Tim": "timothy2",
  Titus: "titus",
  Phlm: "philemon",
  Heb: "hebrews",
  Jas: "james",
  "1Pet": "peter1",
  "2Pet": "peter2",
  "1John": "john1",
  "2John": "john2",
  "3John": "john3",
  Jude: "jude",
  Rev: "revelation",
};

const normalizedBookAbbreviations: Record<string, string> =
  Object.entries(bookAbbreviations).reduce<Record<string, string>>(
    (acc, [abbr, bookId]) => {
      acc[abbr.toLowerCase()] = bookId;
      return acc;
    },
    {},
  );

// Parse verse reference like "Gen 1:1" to verse ID like "genesis-1-1"
const parseVerseReference = (ref: string): string | null => {
  const normalizedRef = ref.trim();
  if (!normalizedRef) {
    return null;
  }

  // Supported formats:
  // - Dot format from lexicon data: "gen.1.1"
  // - Human-readable format: "Gen 1:1"
  const dotMatch = normalizedRef.match(/^([1-3]?[A-Za-z]+)\.(\d+)\.(\d+)$/);
  const spacedMatch = normalizedRef
    .replace(/\s+/g, " ")
    .match(/^([1-3]?[A-Za-z]+)\s+(\d+):(\d+)$/);

  const match = dotMatch ?? spacedMatch;
  if (!match) {
    return null;
  }

  const [, bookAbbr, chapterValue, verseValue] = match;
  const bookId = normalizedBookAbbreviations[bookAbbr.toLowerCase()];
  if (!bookId) return null;

  const chapter = Number.parseInt(chapterValue, 10);
  const verse = Number.parseInt(verseValue, 10);
  if (
    !Number.isFinite(chapter) ||
    chapter <= 0 ||
    !Number.isFinite(verse) ||
    verse <= 0
  ) {
    return null;
  }

  return `${bookId}-${chapter}-${verse}`;
};

const normalizeOfflineInstances = (occurrences: unknown): string[] => {
  if (Array.isArray(occurrences)) {
    return occurrences
      .map((value) => {
        if (typeof value === "string") {
          return value;
        }
        if (value && typeof value === "object") {
          const verse = (value as { verse?: unknown }).verse;
          return typeof verse === "string" ? verse : null;
        }
        return null;
      })
      .filter((value): value is string => value !== null);
  }

  if (occurrences && typeof occurrences === "object") {
    const references = (occurrences as { references?: unknown }).references;
    if (Array.isArray(references)) {
      return references.filter(
        (value): value is string => typeof value === "string",
      );
    }
  }

  return [];
};

const getOfflineOccurrencesCount = (
  occurrences: unknown,
  instances: string[],
): number => {
  if (occurrences && typeof occurrences === "object") {
    const total = (occurrences as { total?: unknown }).total;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
      return total;
    }
  }

  return instances.length;
};

const WordAnalysisBottomSheetComponent = (
  {
    word,
    currentVerseId,
    isBesorah = false,
    hasNavigationDock = true,
    onClosed,
  }: WordAnalysisBottomSheetProps,
  ref: React.ForwardedRef<BottomSheetMethods>,
) => {
  const sheetRef = useRef<BottomSheetMethods | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      expand: () => sheetRef.current?.expand(),
      collapse: () => sheetRef.current?.collapse(),
      close: () => sheetRef.current?.close(),
      forceClose: () => sheetRef.current?.forceClose(),
      snapToIndex: (index: number) => sheetRef.current?.snapToIndex(index),
      snapToPosition: (position: number | string) =>
        sheetRef.current?.snapToPosition(position),
    }),
    [],
  );
  const themeMode = useAppStore((state: AppState) => state.themeMode);
  const insets = useSafeAreaInsets();
  const bottomPadding =
    spacing[8] +
    (hasNavigationDock
      ? getNavigationDockContentPadding(insets.bottom)
      : insets.bottom);
  const { height: screenHeight } = useWindowDimensions();
  const hebrewFontScale = useAppStore(
    (state: AppState) => state.hebrewFontScale,
  );
  const language = useAppStore((state: AppState) => state.language);
  const { t } = useTranslation();
  const colors = getColors(themeMode);
  const styles = useMemo(
    () => createStyles(colors, hebrewFontScale),
    [colors, hebrewFontScale],
  );
  const snapPoints = useMemo(() => {
    const minHeight = Math.max(0, screenHeight * 0.5);
    const maxHeight = Math.max(0, screenHeight * 0.8);
    if (maxHeight <= minHeight) {
      return [minHeight];
    }
    return [minHeight, maxHeight];
  }, [screenHeight]);
  const [activeTab, setActiveTab] = useState<TabType>("masoretic");
  const [lexiconEntry, setLexiconEntry] = useState<LexiconResponse | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [dssLexiconEntry, setDssLexiconEntry] =
    useState<LexiconResponse | null>(null);
  const [isDssLoading, setIsDssLoading] = useState(false);
  const [showAllInstances, setShowAllInstances] = useState(false);
  const [showStudyMeanings, setShowStudyMeanings] = useState(false);
  const [prefixEntries, setPrefixEntries] = useState<
    Record<string, PrefixResponse | null>
  >({});
  const showNikud = useAppStore((state: AppState) => state.showNikud);
  const showCantillation = useAppStore(
    (state: AppState) => state.showCantillation,
  );
  const hasDssVariant = Boolean(
    word?.dssWord ||
    word?.dssStrong ||
    word?.dssCommentaryEn ||
    word?.dssCommentaryEs ||
    word?.dssCommentaryHe,
  );
  const strongNumber = useMemo(() => {
    return resolveStrongNumber(word?.strong, word?.morph);
  }, [word?.strong, word?.morph]);

  const dssStrongNumber = useMemo(() => {
    return resolveStrongNumber(word?.dssStrong, undefined);
  }, [word?.dssStrong]);
  // Keep in sync with web/src/app/App.tsx transliteration selection logic.
  const wordTransliteration = useMemo(() => {
    const masoreticTranslit =
      language === "en"
        ? (word?.translit_en ?? lexiconEntry?.translit_en)
        : language === "es"
          ? (word?.translit_es ?? lexiconEntry?.translit_es)
          : (word?.translit_he ?? lexiconEntry?.translit_he);

    if (activeTab === "qumran") {
      const qumranTranslitFromWord =
        language === "en"
          ? word?.dss_translit_en
          : language === "es"
            ? word?.dss_translit_es
            : undefined;
      if (qumranTranslitFromWord) return qumranTranslitFromWord;

      if (dssStrongNumber && strongNumber && dssStrongNumber === strongNumber) {
        return masoreticTranslit;
      }
      const strongTranslit =
        language === "en"
          ? dssLexiconEntry?.translit_en
          : language === "es"
            ? dssLexiconEntry?.translit_es
            : undefined;
      if (strongTranslit) return strongTranslit;
      return undefined;
    }
    return masoreticTranslit;
  }, [
    activeTab,
    language,
    word?.translit_en,
    word?.translit_es,
    word?.translit_he,
    word?.dss_translit_en,
    word?.dss_translit_es,
    lexiconEntry?.translit_en,
    lexiconEntry?.translit_es,
    lexiconEntry?.translit_he,
    dssLexiconEntry?.translit_en,
    dssLexiconEntry?.translit_es,
    strongNumber,
    dssStrongNumber,
  ]);

  const displayHebrew = useMemo(() => {
    const baseWord =
      activeTab === "qumran" && word?.dssWord
        ? word.dssWord
        : (word?.text ?? lexiconEntry?.hebrew ?? "—");
    let base = baseWord;
    if (!showNikud) {
      base = stripNikud(base);
    }
    if (!showCantillation) {
      base = stripCantillation(base);
    }
    base = stripMeteg(base);
    base =
      word?.source_language === "greek"
        ? base.replace(/\//g, "")
        : removeMaqafForDisplay(
            normalizeHebrewDisplay(base).replace(/\//g, ""),
          );
    if (isBesorah) {
      base = removeSofPasukForDisplay(base);
    }
    return base;
  }, [
    activeTab,
    isBesorah,
    lexiconEntry?.hebrew,
    word,
    showNikud,
    showCantillation,
  ]);

  const prefixSegments = useMemo(() => {
    if (!word?.text || !word?.prefixes?.length) {
      return { prefixes: [], root: word?.text ?? "" };
    }
    let displayBase = normalizeHebrewDisplay(
      stripMeteg(stripCantillation(word.text)),
    );
    if (!showNikud) {
      displayBase = stripNikud(displayBase);
    }
    displayBase = removeMaqafForDisplay(displayBase.replace(/\//g, ""));
    if (isBesorah) {
      displayBase = removeSofPasukForDisplay(displayBase);
    }
    return getPrefixSegments(displayBase, word.prefixes);
  }, [isBesorah, showNikud, word]);

  useEffect(() => {
    let cancelled = false;
    const requestedStrong = strongNumber;
    const loadLexicon = async () => {
      if (!requestedStrong) {
        setLexiconEntry(null);
        return;
      }
      setLexiconEntry(null);
      setIsLoading(true);
      try {
        let entry: LexiconResponse | null = null;
        try {
          entry =
            word?.source_language === "greek"
              ? await loadGreekLexiconEntry(requestedStrong, language)
              : await loadLexiconEntryFromStatic(requestedStrong, language);
        } catch {
          entry = null;
        }
        if (!entry) {
          try {
            const offlineEntry = await fetchLexiconEntry(requestedStrong);
            if (offlineEntry) {
              const instances = normalizeOfflineInstances(offlineEntry.occurrences);
              const offlineDefs = Array.isArray(offlineEntry.definitions)
                ? (offlineEntry.definitions as LexiconResponse["definitions"]).filter(
                    (definition) => definition.language === language,
                  )
                : [];
              const structured = structureMappedDefinitions(offlineDefs);
              entry = {
                strong_number: String(offlineEntry.strong ?? requestedStrong),
                hebrew: offlineEntry.hebrew
                  ? String(offlineEntry.hebrew)
                  : undefined,
                definitions: structured.gloss,
                gloss: structured.gloss,
                senses:
                  structured.senses.length > 0 ? structured.senses : undefined,
                fuller_definitions:
                  structured.fuller.length > 0 ? structured.fuller : undefined,
                study_definitions:
                  structured.study.length > 0 ? structured.study : undefined,
                root: offlineEntry.root ? String(offlineEntry.root) : undefined,
                root_strong: offlineEntry.root_strong
                  ? String(offlineEntry.root_strong)
                  : undefined,
                root_definitions: [],
                occurrences_count: getOfflineOccurrencesCount(
                  offlineEntry.occurrences,
                  instances,
                ),
                instances,
              };
            }
          } catch {
            entry = null;
          }
        }
        if (
          cancelled ||
          (entry &&
            !isCurrentLexiconResult(requestedStrong, entry.strong_number))
        ) {
          return;
        }
        setLexiconEntry(entry);
        if (!cancelled) {
          setIsLoading(false);
        }
        const shouldLoadInstances = entry
          ? word?.source_language === "greek"
            ? entry.instances.length === 0
            : entry.occurrences_count > entry.instances.length
          : false;
        if (entry && shouldLoadInstances) {
          const instances =
            word?.source_language === "greek"
              ? await loadGreekOccurrenceInstances(entry.strong_number)
              : await loadLexiconInstances(entry.strong_number);
          if (cancelled || !instances) return;
          setLexiconEntry((current) =>
            current &&
            isCurrentLexiconResult(requestedStrong, current.strong_number)
              ? { ...current, ...instances, instances: instances.instances ?? [] }
              : current,
          );
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };
    loadLexicon();
    return () => {
      cancelled = true;
    };
  }, [strongNumber, language, word?.source_language, word?.text]);

  useEffect(() => {
    let cancelled = false;
    const loadDssLexicon = async () => {
      if (!dssStrongNumber) {
        setDssLexiconEntry(null);
        return;
      }
      setDssLexiconEntry(null);
      setIsDssLoading(true);
      try {
        let entry: LexiconResponse | null = null;
        try {
          entry = await loadLexiconEntryFromStatic(dssStrongNumber, language);
        } catch {
          entry = null;
        }
        if (!entry) {
          try {
            const offlineEntry = await fetchLexiconEntry(dssStrongNumber);
            if (offlineEntry) {
              const instances = normalizeOfflineInstances(offlineEntry.occurrences);
              const offlineDefs = Array.isArray(offlineEntry.definitions)
                ? (offlineEntry.definitions as LexiconResponse["definitions"])
                : [];
              const structured = structureMappedDefinitions(offlineDefs);
              entry = {
                strong_number: String(offlineEntry.strong ?? dssStrongNumber),
                hebrew: offlineEntry.hebrew
                  ? String(offlineEntry.hebrew)
                  : undefined,
                definitions: structured.gloss,
                gloss: structured.gloss,
                senses:
                  structured.senses.length > 0 ? structured.senses : undefined,
                fuller_definitions:
                  structured.fuller.length > 0 ? structured.fuller : undefined,
                study_definitions:
                  structured.study.length > 0 ? structured.study : undefined,
                root: offlineEntry.root ? String(offlineEntry.root) : undefined,
                root_strong: offlineEntry.root_strong
                  ? String(offlineEntry.root_strong)
                  : undefined,
                root_definitions: [],
                occurrences_count: getOfflineOccurrencesCount(
                  offlineEntry.occurrences,
                  instances,
                ),
                instances,
              };
            }
          } catch {
            entry = null;
          }
        }
        if (!cancelled) {
          setDssLexiconEntry(entry);
        }
      } finally {
        if (!cancelled) {
          setIsDssLoading(false);
        }
      }
    };
    loadDssLexicon();
    return () => {
      cancelled = true;
    };
  }, [dssStrongNumber, language, word?.dssWord]);

  useEffect(() => {
    // Reset to default tab when a new word is selected
    setActiveTab(hasDssVariant ? "qumran" : "masoretic");
    setShowAllInstances(false);
    setShowStudyMeanings(false);
  }, [word?.strong, word?.dssStrong, hasDssVariant]);

  useEffect(() => {
    if (!hasDssVariant && activeTab === "qumran") {
      setActiveTab("masoretic");
    }
  }, [activeTab, hasDssVariant]);

  useEffect(() => {
    const loadPrefixes = async () => {
      if (!word?.prefixes?.length) {
        setPrefixEntries({});
        return;
      }

      const entries: Record<string, PrefixResponse | null> = {};
      await Promise.all(
        word.prefixes.map(async (prefixId) => {
          try {
            const entry = await loadPrefixEntryFromStatic(prefixId);
            entries[prefixId] = entry;
          } catch {
            // Static fetch failed — try offline SQLite fallback
            try {
              const offlineEntry = await fetchPrefixEntry(prefixId);
              entries[prefixId] = offlineEntry
                ? ({
                    id: prefixId,
                    ...(offlineEntry as object),
                  } as PrefixResponse)
                : null;
            } catch {
              entries[prefixId] = null;
            }
          }
        }),
      );

      setPrefixEntries(entries);
    };

    loadPrefixes();
  }, [word?.prefixes]);

  useEffect(() => {
    // Clear lexicon and prefix entries when the current verse changes to avoid showing stale data
    setLexiconEntry(null);
    setDssLexiconEntry(null);
    setPrefixEntries({});
  }, [currentVerseId]);

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        opacity={0.5}
        pressBehavior="close"
      />
    ),
    [],
  );

  const handleSheetClose = useCallback(() => {
    onClosed?.();
  }, [onClosed]);

  const handleCopyWord = useCallback(async () => {
    if (!displayHebrew || displayHebrew === "—") return;
    try {
      const Clipboard = await import("expo-clipboard");
      await Clipboard.setStringAsync(displayHebrew);
      const message = t("wordCard.copiedToClipboard");
      if (Platform.OS === "android") {
        ToastAndroid.show(message, ToastAndroid.SHORT);
        return;
      }
      Alert.alert(message);
    } catch {
      Alert.alert("Clipboard module unavailable on this build.");
    }
  }, [displayHebrew, t]);

  const formatMeaningText = useCallback(
    (text: string) => formatDefinitionMeaningForDisplay(text),
    [],
  );

  const normalizeMeaningDisplay = useCallback(
    (value: string) =>
      stripCantillation(stripNikud(value)).replace(/\//g, "").trim(),
    [],
  );

  const meaningsList = useMemo(() => {
    let rawMeanings: string[] = [];
    if (lexiconEntry?.definitions?.length) {
      rawMeanings = lexiconEntry.definitions
        .map((item) => (item.text ? normalizeMeaningDisplay(item.text) : ""))
        .filter(Boolean);
    } else if (!word) {
      return ["—"];
    } else if (word.morph?.includes("Np")) {
      return [t("wordCard.properName")];
    } else if (!word.meanings?.length && !word.gloss) {
      return [t("wordCard.definitionNotAvailable")];
    } else {
      const meanings = word.meanings?.length ? word.meanings : [word.gloss];
      // If user language is not Hebrew, prefer Latin-script meanings to avoid mixing languages
      const preferLatin = language !== "he";
      const isLatin = (s: string) => /[A-Za-zÀ-ž0-9]/.test(s);
      rawMeanings = meanings
        .map((m) => (m ? normalizeMeaningDisplay(m) : ""))
        .filter(Boolean)
        .filter((m) => (preferLatin ? isLatin(m) : true));

      // If filtering removed all items and we have raw ones, fall back to unfiltered normalized list
      if (!rawMeanings.length && meanings) {
        rawMeanings = meanings
          .map((m) => (m ? normalizeMeaningDisplay(m) : ""))
          .filter(Boolean);
      }
    }

    const formatted = rawMeanings.map((item) => formatMeaningText(item));
    return formatted.length ? formatted : ["—"];
  }, [
    lexiconEntry,
    word,
    language,
    t,
    formatMeaningText,
    normalizeMeaningDisplay,
  ]);

  const senseMeaningsList = useMemo(() => {
    if (!lexiconEntry?.senses?.length) {
      return [];
    }
    return lexiconEntry.senses
      .map((item) =>
        item.text
          ? formatMeaningText(normalizeMeaningDisplay(item.text))
          : "",
      )
      .filter(Boolean);
  }, [lexiconEntry, formatMeaningText, normalizeMeaningDisplay]);

  const fullerMeaningsList = useMemo(() => {
    if (!lexiconEntry?.fuller_definitions?.length) {
      return [];
    }
    return lexiconEntry.fuller_definitions
      .map((item) =>
        item.text
          ? formatMeaningText(normalizeMeaningDisplay(item.text))
          : "",
      )
      .filter(Boolean);
  }, [lexiconEntry, formatMeaningText, normalizeMeaningDisplay]);

  const studyMeaningsList = useMemo(() => {
    if (!lexiconEntry?.study_definitions?.length) {
      return [];
    }
    return lexiconEntry.study_definitions
      .map((item) =>
        item.text
          ? formatMeaningText(normalizeMeaningDisplay(item.text))
          : "",
      )
      .filter(Boolean);
  }, [lexiconEntry, formatMeaningText, normalizeMeaningDisplay]);

  const dssMeaningsList = useMemo(() => {
    const normalizeForDisplay = (value: string) =>
      stripCantillation(stripNikud(value)).replace(/\//g, "").trim();

    if (!dssLexiconEntry?.definitions?.length) {
      return ["—"];
    }

    const rawMeanings = dssLexiconEntry.definitions
      .map((item) => (item.text ? normalizeForDisplay(item.text) : ""))
      .filter(Boolean);

    const formatted = rawMeanings.map((item) =>
      formatDefinitionMeaningForDisplay(item),
    );
    return formatted.length ? formatted : ["—"];
  }, [dssLexiconEntry]);

  const formatRootMeaningText = (text: string) => {
    if (text === "ALREADY ROOT") {
      return t("wordCard.alreadyRoot");
    }
    if (text === "—") {
      return text;
    }
    return formatDefinitionMeaningForDisplay(text);
  };

  const isDerivedRoot = Boolean(lexiconEntry?.root_strong || word?.root);

  const rootMeaningText = useMemo(() => {
    // If this entry is itself a root, show ALREADY ROOT
    if (!isDerivedRoot) return "ALREADY ROOT";

    if (lexiconEntry?.root_definitions?.length) {
      return (
        lexiconEntry.root_definitions.map((item) => item.text).join(", ") || "—"
      );
    }
    if (!word?.rootMeaning) return "—";
    return word.rootMeaning;
  }, [lexiconEntry, word, isDerivedRoot]);

  const isDssDerivedRoot = Boolean(
    dssLexiconEntry?.root_strong || dssLexiconEntry?.root,
  );

  const dssRootMeaningText = useMemo(() => {
    if (!isDssDerivedRoot) return "ALREADY ROOT";
    if (dssLexiconEntry?.root_definitions?.length) {
      return (
        dssLexiconEntry.root_definitions.map((item) => item.text).join(", ") ||
        "—"
      );
    }
    return "—";
  }, [dssLexiconEntry, isDssDerivedRoot]);

  const dssCommentary = useMemo(() => {
    if (!word) return undefined;
    return getDssCommentaryForLanguage(language, word);
  }, [language, word]);

  const isQumranTab = hasDssVariant && activeTab === "qumran";
  const activeStrongNumber = isQumranTab ? dssStrongNumber : strongNumber;
  const occurrencesCount = lexiconEntry?.occurrences_count ?? 0;

  return (
    <BottomSheet
      ref={sheetRef}
      index={-1}
      snapPoints={snapPoints}
      enableDynamicSizing={false}
      enablePanDownToClose
      backgroundStyle={
        hasDssVariant ? styles.sheetBackgroundDss : styles.sheetBackground
      }
      handleIndicatorStyle={styles.sheetHandle}
      onClose={handleSheetClose}
      backdropComponent={renderBackdrop}
      animateOnMount={false}
    >
      <BottomSheetScrollView
        style={styles.content}
        contentContainerStyle={{ paddingBottom: bottomPadding }}
      >
        {/* Show empty state when no word is selected */}
        {!word ? (
          <View style={styles.headerSection}>
            <Text style={styles.emptyText}>
              {t("wordCard.selectWordPrompt")}
            </Text>
          </View>
        ) : (
          <>
            {/* Header: Hebrew word + transliteration */}
            <View style={styles.headerSection}>
              <Pressable
                onPress={handleCopyWord}
                style={styles.headerWordPressable}
              >
                <Text style={[styles.hebrew, isQumranTab && styles.hebrewQumran]}>
                  {prefixSegments.prefixes.length > 0 && !isQumranTab ? (
                    <Text style={{ color: colors.textHebrew }}>
                      {`${prefixSegments.prefixes.join("")}${prefixSegments.root}`}
                    </Text>
                  ) : (
                    displayHebrew
                  )}
                </Text>
              </Pressable>
              {wordTransliteration ? (
                <Text style={styles.transliteration}>
                  {wordTransliteration}
                </Text>
              ) : null}
              {occurrencesCount > 0 && !isQumranTab && (
                <Text style={styles.occurrencesText}>
                  {t("wordCard.appearsCount", {
                    count: occurrencesCount,
                  })}
                </Text>
              )}
              {activeStrongNumber ? (
                <Text style={styles.occurrencesText}>{activeStrongNumber}</Text>
              ) : null}
            </View>

            {/* Toggle: Qumran / Masoretic */}
            <View style={styles.toggleContainer}>
              {hasDssVariant ? (
                <Pressable
                  style={[
                    styles.toggleButton,
                    activeTab === "qumran" && styles.toggleButtonActive,
                  ]}
                  onPress={() => setActiveTab("qumran")}
                >
                  <Text
                    style={[
                      styles.toggleText,
                      activeTab === "qumran" && styles.toggleTextActive,
                    ]}
                  >
                    {t("wordCard.qumran")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                style={[
                  styles.toggleButton,
                  activeTab === "masoretic" && styles.toggleButtonActive,
                ]}
                onPress={() => setActiveTab("masoretic")}
              >
                <Text
                  style={[
                    styles.toggleText,
                    activeTab === "masoretic" && styles.toggleTextActive,
                  ]}
                >
                  {hasDssVariant
                    ? t("wordCard.masoretic")
                    : t("wordCard.meanings")}
                </Text>
              </Pressable>
              {!hasDssVariant ? (
                <Pressable
                  style={[
                    styles.toggleButton,
                    activeTab === "instances" && styles.toggleButtonActive,
                  ]}
                  onPress={() => setActiveTab("instances")}
                >
                  <Text
                    style={[
                      styles.toggleText,
                      activeTab === "instances" && styles.toggleTextActive,
                    ]}
                  >
                    {t("wordCard.instances")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {hasDssVariant ? (
              <View style={styles.secondaryToggleContainer}>
                <Pressable
                  style={[
                    styles.secondaryToggleButton,
                    activeTab === "instances" &&
                      styles.secondaryToggleButtonActive,
                  ]}
                  onPress={() => setActiveTab("instances")}
                >
                  <Text
                    style={[
                      styles.secondaryToggleText,
                      activeTab === "instances" &&
                        styles.secondaryToggleTextActive,
                    ]}
                  >
                    {t("wordCard.instances")}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {/* Tab Content */}
            {activeTab === "masoretic" ? (
              <>
                {/* Senses section — gloss + BDB chips under one title */}
                <Text style={styles.sectionLabel}>
                  {t("wordCard.senses")}
                </Text>
                {isLoading ? (
                  <Text style={styles.emptyText}>
                    {t("wordCard.loadingDefinitions")}
                  </Text>
                ) : null}
                <View style={styles.meaningsList}>
                  {meaningsList.length > 0 && meaningsList[0] !== "—" ? (
                    <View style={styles.meaningsChipRow}>
                      {meaningsList.map((meaning, index) => (
                        <View
                          key={`gloss-${meaning}-${index}`}
                          style={styles.glossChip}
                        >
                          <Text style={styles.glossChipText}>{meaning}</Text>
                        </View>
                      ))}
                    </View>
                  ) : meaningsList[0] === "—" ? (
                    <Text style={styles.meaningsBullet}>—</Text>
                  ) : null}
                  {senseMeaningsList.length > 0 ? (
                    <View style={styles.meaningsChipRow}>
                      {senseMeaningsList.map((meaning, index) => (
                        <View
                          key={`sense-${meaning}-${index}`}
                          style={styles.senseChip}
                        >
                          <Text style={styles.senseChipText}>{meaning}</Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                  {fullerMeaningsList.length > 0 ||
                  studyMeaningsList.length > 0 ? (
                    <>
                      <Pressable
                        style={styles.showMoreButton}
                        onPress={() =>
                          setShowStudyMeanings((open) => !open)
                        }
                      >
                        <Text style={styles.showMoreText}>
                          {showStudyMeanings
                            ? t("wordCard.hideStudy")
                            : t("wordCard.moreStudy")}
                        </Text>
                      </Pressable>
                      {showStudyMeanings ? (
                        <>
                          {fullerMeaningsList.length > 0 ? (
                            <>
                              <Text style={styles.sectionLabel}>
                                {t("wordCard.fullerMeaning")}
                              </Text>
                              {fullerMeaningsList.map((meaning, index) => (
                                <Text
                                  key={`fuller-${meaning}-${index}`}
                                  style={styles.meaningsBullet}
                                >
                                  {meaning}
                                </Text>
                              ))}
                            </>
                          ) : null}
                          {studyMeaningsList.length > 0 ? (
                            <>
                              <Text style={styles.sectionLabel}>
                                {t("wordCard.studyNotes")}
                              </Text>
                              {studyMeaningsList.map((meaning, index) => (
                                <Text
                                  key={`study-${meaning}-${index}`}
                                  style={styles.meaningsBullet}
                                >
                                  {meaning}
                                </Text>
                              ))}
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </>
                  ) : null}
                </View>

                <ContextualRelatedSection
                  strong={word?.strong}
                  verse={verseRefFromDisplayId(currentVerseId)}
                  language={language}
                />

                {word?.prefixes?.length ? (
                  <>
                    <View style={styles.sectionDivider} />
                    <View style={styles.prefixesSection}>
                      <Text style={styles.sectionLabel}>
                        {t("wordCard.preposition")}
                      </Text>
                      {word.prefixes.map((prefix, index) => {
                        const entry = prefixEntries[prefix];
                        const meanings =
                          entry?.meanings?.[language] ??
                          entry?.meanings?.en ??
                          entry?.meanings?.es ??
                          [];
                        const transliteration =
                          language === "es"
                            ? entry?.transliteration_es
                            : (entry?.transliteration_en ??
                              entry?.transliteration_es);
                        const prefixText =
                          prefixSegments.prefixes[index]?.replace(/\//g, "") ??
                          entry?.main_form ??
                          "";

                        return (
                          <View
                            key={`${prefix}-${index}`}
                            style={styles.prefixItem}
                          >
                            <Text style={styles.prefixHebrew}>
                              {prefixText}
                            </Text>
                            {transliteration ? (
                              <Text style={styles.prefixTransliteration}>
                                {transliteration}
                              </Text>
                            ) : null}
                            {meanings.length ? (
                              <View style={styles.meaningsChipRow}>
                                {meanings.map((meaning, meaningIndex) => (
                                  <View
                                    key={`${prefix}-meaning-${meaningIndex}`}
                                    style={styles.senseChip}
                                  >
                                    <Text style={styles.senseChipText}>
                                      {formatMeaningText(
                                        normalizeMeaningDisplay(meaning),
                                      )}
                                    </Text>
                                  </View>
                                ))}
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  </>
                ) : null}

                {word?.source_language !== "greek" && (
                  <>
                <View style={styles.sectionDivider} />
                {/* Root section */}
                <View style={styles.rootSection}>
                  <Text style={styles.sectionLabel}>{t("wordCard.root")}</Text>
                  {lexiconEntry?.root ||
                  word?.root ||
                  lexiconEntry?.root_strong ? (
                    <>
                      <Text style={styles.rootHebrew}>
                        {(lexiconEntry?.root ?? word?.root ?? "").replace(
                          /\//g,
                          "",
                        )}
                      </Text>
                      {(language === "en"
                        ? lexiconEntry?.root_translit_en
                        : lexiconEntry?.root_translit_es) ||
                      word?.rootTransliteration ? (
                        <Text style={styles.rootTransliteration}>
                          {(language === "en"
                            ? lexiconEntry?.root_translit_en
                            : lexiconEntry?.root_translit_es) ??
                            word?.rootTransliteration}
                        </Text>
                      ) : null}
                      {lexiconEntry?.root_strong ? (
                        <Text style={styles.rootStrong}>
                          {lexiconEntry.root_strong}
                        </Text>
                      ) : null}
                      {/* Show meaning only if root differs from word */}
                      {lexiconEntry?.root_strong &&
                        strongNumber &&
                        lexiconEntry.root_strong !== strongNumber && (
                          <Text style={styles.rootMeaning}>
                            {formatRootMeaningText(rootMeaningText)}
                          </Text>
                        )}
                    </>
                  ) : (
                    <Text style={styles.rootMeaning}>
                      {t("wordCard.alreadyRoot")}
                    </Text>
                  )}
                </View>
                  </>
                )}
              </>
            ) : activeTab === "qumran" ? (
              <>
                <Text style={styles.sectionLabel}>
                  {t("wordCard.commentary")}
                </Text>
                <Text style={styles.commentaryText}>
                  {dssCommentary ?? "—"}
                </Text>

                <View style={styles.sectionDivider} />
                <Text style={styles.sectionLabel}>
                  {t("wordCard.senses")}
                </Text>
                {isDssLoading ? (
                  <Text style={styles.emptyText}>
                    {t("wordCard.loadingDefinitions")}
                  </Text>
                ) : null}
                <View style={styles.meaningsList}>
                  {dssMeaningsList.length > 0 && dssMeaningsList[0] !== "—" ? (
                    <View style={styles.meaningsChipRow}>
                      {dssMeaningsList.map((meaning, index) => (
                        <View
                          key={`dss-gloss-${meaning}-${index}`}
                          style={styles.glossChip}
                        >
                          <Text style={styles.glossChipText}>{meaning}</Text>
                        </View>
                      ))}
                    </View>
                  ) : (
                    <Text style={styles.meaningsBullet}>
                      {dssMeaningsList[0] ?? "—"}
                    </Text>
                  )}
                </View>

                <View style={styles.sectionDivider} />
                <View style={styles.rootSection}>
                  <Text style={styles.sectionLabel}>{t("wordCard.root")}</Text>
                  {dssLexiconEntry?.root || dssLexiconEntry?.root_strong ? (
                    <Text style={styles.rootHebrew}>
                      {(
                        dssLexiconEntry?.root ??
                        dssLexiconEntry?.hebrew ??
                        displayHebrew
                      ).replace(/\//g, "")}
                    </Text>
                  ) : null}
                  {(
                    language === "en"
                      ? dssLexiconEntry?.root_translit_en
                      : dssLexiconEntry?.root_translit_es
                  ) ? (
                    <Text style={styles.rootTransliteration}>
                      {language === "en"
                        ? dssLexiconEntry?.root_translit_en
                        : dssLexiconEntry?.root_translit_es}
                    </Text>
                  ) : null}
                  {dssLexiconEntry?.root_strong ? (
                    <Text style={styles.rootStrong}>
                      {dssLexiconEntry.root_strong}
                    </Text>
                  ) : null}
                  {/* Show meaning only if root differs from word or if no specific DSS root */}
                  {dssLexiconEntry?.root || dssLexiconEntry?.root_strong ? (
                    dssLexiconEntry.root_strong &&
                    dssStrongNumber &&
                    dssLexiconEntry.root_strong !== dssStrongNumber ? (
                      <Text style={styles.rootMeaning}>
                        {formatRootMeaningText(dssRootMeaningText)}
                      </Text>
                    ) : null
                  ) : (
                    <Text style={styles.rootMeaning}>
                      {t("wordCard.alreadyRoot")}
                    </Text>
                  )}
                </View>
              </>
            ) : (
              <>
                {/* Instances section */}
                <Text style={styles.sectionLabel}>
                  {t("wordCard.appearsIn")}
                </Text>
                {lexiconEntry?.instances?.length || word?.instances?.length ? (
                  <View style={styles.instancesContainer}>
                    {(
                      (lexiconEntry?.instances ?? word?.instances ?? []) as (
                        | string
                        | { verse: string; text: string }
                      )[]
                    )
                      .slice(0, showAllInstances ? undefined : 10)
                      .map((instance, index) => {
                        const verseRef =
                          typeof instance === "string"
                            ? instance
                            : instance.verse;
                        return (
                          <Pressable
                            key={`${verseRef}-${index}`}
                            style={({ pressed }) => [
                              styles.instancePill,
                              pressed && styles.instancePillPressed,
                            ]}
                            onPress={() => {
                              const verseId = parseVerseReference(verseRef);
                              if (verseId) {
                                sheetRef.current?.close();
                                router.push({
                                  pathname: "/verse-detail",
                                  params: { id: verseId },
                                });
                              }
                            }}
                          >
                            <Text style={styles.instanceRef}>{formatVerseRef(verseRef, language)}</Text>
                          </Pressable>
                        );
                      })}
                    {!showAllInstances &&
                    (lexiconEntry?.instances?.length ??
                      word?.instances?.length ??
                      0) > 10 ? (
                      <Pressable
                        style={styles.showMoreButton}
                        onPress={() => setShowAllInstances(true)}
                      >
                        <Text style={styles.showMoreText}>
                          {t("wordCard.showMore", {
                            count:
                              (lexiconEntry?.instances?.length ??
                                word?.instances?.length ??
                                0) - 10,
                          })}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : (
                  <Text style={styles.emptyText}>
                    {t("wordCard.noInstances")}
                  </Text>
                )}
              </>
            )}
          </>
        )}
      </BottomSheetScrollView>
    </BottomSheet>
  );
};

export const WordAnalysisBottomSheet = React.forwardRef(
  WordAnalysisBottomSheetComponent,
);

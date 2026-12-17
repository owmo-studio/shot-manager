import { secondaryButton, primaryButton } from "./buttonStyles";
import { useEffect, useRef, useState } from "react";
import type { Ref } from 'react';
import type { AppConfiguration, CacheInventory, LocationChoice } from "../../shared/desktop";
import { errorMessage } from "../../shared/errors";
import type { OptionRemovalPlan, OptionRemovals, TagVocabulary } from "../../shared/organization";
import { brandKey, emptyVocabulary, OPTION_FIELDS, withOptionDefaults } from "../../shared/organization";

const optionTitles = { brand: "Brand", series: "Series", production: "Production", tags: "Tags" } as const;

import { RemoveOptionsDialog } from "./RemoveOptionsDialog";
import { ModalDialog } from "./ModalDialog";

import { ClearCacheButton } from "./ClearCacheButton";

function sizeLabel(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    const unit = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / 1024 ** unit).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][unit] ?? "TB"}`;
}

export function Configuration({ workControlRef }: { workControlRef?: Ref<HTMLDivElement> }) {
    const [configuration, setConfiguration] = useState<AppConfiguration | null>(null);
    const [cacheCleared, setCacheCleared] = useState(false);
    const [libraryChoice, setLibraryChoice] = useState<LocationChoice | null>(null);
    const [clearLibrary, setClearLibrary] = useState(false);
    const [open, setOpen] = useState(false);
    const [libraryError, setLibraryError] = useState<string | null>(null);
    const [busy, setBusy] = useState<"library" | "cache" | "save" | "review" | null>(null);
    const [removalPlan, setRemovalPlan] = useState<OptionRemovalPlan | null>(null);
    const [vocabulary, setVocabulary] = useState<TagVocabulary | null>(null);
    const [removals, setRemovals] = useState<OptionRemovals>(emptyVocabulary);
    const [optionsError, setOptionsError] = useState<string | null>(null);
    const [vocabularyError, setVocabularyError] = useState<string | null>(null);
    const [cacheInventory, setCacheInventory] = useState<CacheInventory | null>(null);
    const [cacheSummaryError, setCacheSummaryError] = useState<string | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const mutation = useRef(false);
    const requestVersion = useRef(0);
    const hasOptionChanges = OPTION_FIELDS.some((field) => removals[field].length > 0) || !!removals.unlinks?.length;
    const hasChanges = cacheCleared || hasOptionChanges || !!libraryChoice || clearLibrary;

    function closeConfiguration() {
        setOpen(false);
        if (cacheCleared) window.location.reload();
    }

    function showConfiguration() {
        setLibraryChoice(null);
        setClearLibrary(false);
        setLibraryError(null);
        setVocabulary(null);
        setRemovals(emptyVocabulary());
        setOptionsError(null);
        setVocabularyError(null);
        setOpen(true);
    }

    useEffect(() => {
        let disposed = false;
        window.desktop
            .getConfiguration()
            .then((value) => {
                if (!disposed) {
                    setConfiguration(value);
                }
            })
            .catch(() => {
                if (!disposed) setLibraryError("Could not load configuration.");
            });
        return () => {
            disposed = true;
        };
    }, []);

    useEffect(() => {
        if (!open) return;
        const element = dialog.current;
        element?.showModal();
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        async function refresh() {
            if (!mutation.current) {
                const version = requestVersion.current;
                const [options] = await Promise.allSettled([window.desktop.getTagVocabulary()]);
                if (!disposed && version === requestVersion.current) {
                    if (options.status === "fulfilled") {
                        setVocabulary(withOptionDefaults(options.value));
                        setVocabularyError(null);
                    } else setVocabularyError("Could not load saved options.");
                }
            }
            if (!disposed) timer = setTimeout(refresh, 2000);
        }
        void window.desktop
            .getConfiguration()
            .then((value) => {
                if (!disposed) {
                    setConfiguration(value);
                }
            })
            .catch((error) => {
                if (!disposed) setLibraryError(errorMessage(error, "Could not load configuration."));
            });
        void refresh();
        return () => {
            disposed = true;
            clearTimeout(timer);
            element?.close();
        };
    }, [open]);

    useEffect(() => {
        if (!open) return;
        let disposed = false;
        setCacheInventory(null);
        setCacheSummaryError(null);
        void window.desktop.getCacheInventory()
            .then(value => { if (!disposed) setCacheInventory(value); })
            .catch(reason => { if (!disposed) setCacheSummaryError(errorMessage(reason, "Cache summary unavailable.")); });
        return () => { disposed = true; };
    }, [open]);

    async function chooseLibrary() {
        if (mutation.current) return;
        mutation.current = true;
        requestVersion.current++;
        setBusy("library");
        setLibraryError(null);
        try {
            const next = await window.desktop.chooseLibrary();
            if (next) {
                setLibraryChoice(next);
                setClearLibrary(false);
            }
        } catch (error) {
            setLibraryError(errorMessage(error, "Could not choose Library location."));
        } finally {
            mutation.current = false;
            setBusy(null);
        }
    }

    // Takes a Series or Production out of one Brand's section, or out of No Brand.
    function unlinkOption(brand: string | null, field: "series" | "production", name: string) {
        setRemovals((current) => ({ ...current, unlinks: [...(current.unlinks ?? []), { brand, field, name }] }));
    }

    async function saveOptions(reviewToken?: string) {
        if ((mutation.current && !reviewToken) || !hasChanges || (hasOptionChanges && !vocabulary)) return;
        mutation.current = true;
        requestVersion.current++;
        setBusy("save");
        setOptionsError(null);
        let reviewing = false;
        let optionsSaved = false;
        try {
            if (hasOptionChanges && !reviewToken) {
                const plan = await window.desktop.previewConfigurationOptions(removals);
                if (plan.clips.length) {
                    reviewing = true;
                    setRemovalPlan(plan);
                    setBusy("review");
                    return;
                }
                reviewToken = plan.reviewToken;
            }
            if (hasOptionChanges) {
                const result = await window.desktop.saveConfigurationOptions(removals, reviewToken!);
                setVocabulary(withOptionDefaults(result.vocabulary));
                setRemovals(emptyVocabulary());
                optionsSaved = true;
                window.dispatchEvent(new Event("organization-options-changed"));
            }
            let warning: string | undefined;
            let workspaceReset = false;
            if (libraryChoice || clearLibrary) {
                const result = await window.desktop.saveConfigurationLocations({
                    ...(clearLibrary ? { library: null } : libraryChoice ? { library: libraryChoice.token } : {}),
                });
                setConfiguration(result.configuration);
                setLibraryChoice(null);
                setClearLibrary(false);
                if ((libraryChoice || clearLibrary) && !cacheCleared) window.dispatchEvent(new Event("configuration-changed"));
                warning = result.warning;
                workspaceReset = !!result.workspaceReset;
            }
            if (warning) {
                setOptionsError(warning);
                setRemovalPlan(null);
                return;
            }
            setOpen(false);
            setRemovalPlan(null);
            if (workspaceReset || cacheCleared) window.location.reload();
        } catch (error) {
            setRemovalPlan(null);
            setOptionsError(
                (optionsSaved ? "Options were saved. Location changes could not be saved: " : "") +
                    errorMessage(
                        error,
                        "Could not save. Wait for scans to finish, then Save again.",
                    ),
            );
        } finally {
            // Keep configuration controls locked while the confirmation is open.
            if (!reviewing) {
                mutation.current = false;
                setBusy(null);
            }
        }
    }

    const buttonStyle = secondaryButton;
    const libraryPath = configuration?.libraryPath;
    const draftLibraryPath = clearLibrary ? null : (libraryChoice?.path ?? libraryPath);
    return (
        <>
            <div className="flex min-w-0 items-center justify-end gap-3">
                <span
                    title={libraryPath ?? undefined}
                    aria-label="Library location"
                    className={`min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] px-2 py-1 text-right text-xs ${libraryPath ? "text-zinc-400" : "text-red-400"}`}
                >
                    {configuration
                        ? (libraryPath ?? "Library Not Configured")
                        : libraryError
                          ? "configuration unavailable"
                          : "Loading…"}
                </span>
                <div ref={workControlRef} className="flex shrink-0 items-center" />
                <button
                    aria-label="Configuration"
                    title="Configuration"
                    onClick={showConfiguration}
                    className="grid size-8 shrink-0 place-items-center rounded-md text-zinc-400 transition hover:bg-white/8 hover:text-zinc-100"
                >
                    <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        className="size-5"
                        aria-hidden="true"
                    >
                        <path
                            strokeLinejoin="round"
                            d="m9.5 3-.6 2.3-1.7 1L5 5.7 2.5 10l1.7 1.7v2L2.5 15.4 5 19.7l2.2-.6 1.7 1 .6 2.3h5l.6-2.3 1.7-1 2.2.6 2.5-4.3-1.7-1.7v-2l1.7-1.7L19 5.7l-2.2.6-1.7-1L14.5 3z"
                            transform="translate(0 -1) scale(1 .96)"
                        />
                        <circle cx="12" cy="11.5" r="3" />
                    </svg>
                </button>
            </div>
            {open && (
                <dialog
                    ref={dialog}
                    aria-labelledby="configuration-title"
                    onCancel={(event) => {
                        event.preventDefault();
                        if (!mutation.current) closeConfiguration();
                    }}
                    className="m-auto max-h-[calc(100vh-48px)] w-[720px] max-w-[calc(100vw-48px)] overflow-y-auto rounded-2xl border border-white/10 bg-[#1b2029] p-6 text-zinc-200 shadow-2xl backdrop:bg-black/60"
                >
                    <div className="flex items-start justify-between">
                        <div>
                            <h2 id="configuration-title" className="text-lg font-medium">Configuration</h2>
                            <p aria-label="Application version" className="mt-1 text-xs text-zinc-400">{__APP_VERSION__}</p>
                        </div>
                        <button
                            autoFocus
                            disabled={!!busy}
                            onClick={closeConfiguration}
                            aria-label="Close configuration"
                            className="grid size-8 place-items-center rounded-md text-xl text-zinc-400 hover:bg-white/8 hover:text-white disabled:opacity-40"
                        >
                            ×
                        </button>
                    </div>
                    <div className="mt-6 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-4">
                        <button
                            onClick={() => void chooseLibrary()}
                            disabled={!!busy}
                            className={`whitespace-nowrap ${buttonStyle}`}
                        >
                            {busy === "library" ? "Choosing…" : "Set Library Location"}
                        </button>
                        <div className="flex min-w-0 items-center gap-2">
                            <p
                                aria-label="Configured Library location"
                                role={libraryError ? "alert" : undefined}
                                className={`min-w-0 flex-1 break-all text-sm leading-5 ${draftLibraryPath && !libraryError ? "text-zinc-400" : "text-red-400"}`}
                            >
                                {libraryError ??
                                    draftLibraryPath ??
                                    (clearLibrary
                                        ? "Clears on Save"
                                        : configuration
                                          ? "Library Not Configured"
                                          : "Loading…")}
                            </p>
                            {!clearLibrary && (libraryChoice || configuration?.libraryPath) && (
                                <button
                                    type="button"
                                    aria-label="Clear Library location"
                                    title="Clear Library location on Save"
                                    disabled={!!busy}
                                    onClick={() => {
                                        setClearLibrary(true);
                                        setLibraryChoice(null);
                                        setLibraryError(null);
                                    }}
                                    className={`shrink-0 ${buttonStyle}`}
                                >
                                    Clear
                                </button>
                            )}
                        </div>
                    </div>
                    {vocabulary ? <BrandOptions vocabulary={vocabulary} removals={removals} disabled={!!busy}
                        onRemoveBrand={(brand) => setRemovals((current) => brandRemoval(current, vocabulary, brand))} onUnlink={unlinkOption} />
                        : <p className="mt-6 text-xs text-zinc-600">Loading…</p>}
                    <section className="mt-6" aria-labelledby="cache-summary-title">
                        <h3 id="cache-summary-title" className="text-xs font-medium text-zinc-400">Cache Summary</h3>
                        <p aria-label="Cache summary" className="mt-2 text-xs leading-5 text-zinc-300">
                            {cacheSummaryError ?? (cacheInventory
                                ? <><span className="block text-base font-medium text-zinc-200">{sizeLabel(cacheInventory.total.bytes)} used</span>
                                    <span className="mt-1 block text-zinc-500">Proxies: {sizeLabel(cacheInventory.proxies.bytes)} · Thumbnails: {sizeLabel(cacheInventory.thumbnails.bytes)} · Metadata: {sizeLabel((cacheInventory.catalogue?.bytes ?? 0) + cacheInventory.metadata.bytes + cacheInventory.fingerprints.bytes)}</span></>
                                : "Loading…")}
                        </p>
                        <p className="mt-1 text-[11px] leading-5 text-zinc-500">Unused shot data clears after 90 days.</p>
                    </section>
                    {(optionsError || vocabularyError) && (
                        <p role="alert" className="mt-4 text-xs text-red-300">
                            {optionsError ?? vocabularyError}
                        </p>
                    )}
                    <div className="mt-8 flex items-center justify-end gap-3">
                        <div className="mr-auto flex items-center gap-2">
                            <ClearCacheButton
                                disabled={!!busy}
                                onBusyChange={(value) => {
                                    mutation.current = value;
                                    requestVersion.current++;
                                    setBusy(value ? "cache" : null);
                                }}
                                onReset={() => {
                                    setCacheCleared(true);
                                    void window.desktop.getCacheInventory().then(setCacheInventory).catch(reason => setCacheSummaryError(errorMessage(reason, "Cache summary unavailable.")));
                                }}
                            />
                            <button
                                type="button"
                                disabled={!!busy}
                                onClick={() =>
                                    void window.desktop
                                        .browseCache()
                                        .catch((error) =>
                                            setOptionsError(errorMessage(error, "Could not open Cache in Finder.")),
                                        )
                                }
                                className={buttonStyle}
                            >
                                Browse Cache
                            </button>
                        </div>
                        <button type="button" disabled={!!busy} onClick={closeConfiguration} className={buttonStyle}>
                            Cancel
                        </button>
                        <button
                            type="button"
                            aria-label="Save configuration"
                            disabled={!!busy || !hasChanges || (hasOptionChanges && !vocabulary)}
                            onClick={() => void saveOptions()}
                            className={primaryButton}
                        >
                            {busy === "save" ? "Saving…" : "Save"}
                        </button>
                    </div>
                    {removalPlan && (
                        <RemoveOptionsDialog
                            plan={removalPlan}
                            busy={busy === "save"}
                            onCancel={() => {
                                setRemovalPlan(null);
                                setRemovals(emptyVocabulary());
                                setOptionsError(null);
                                mutation.current = false;
                                setBusy(null);
                            }}
                            onConfirm={() => void saveOptions(removalPlan.reviewToken)}
                        />
                    )}
                </dialog>
            )}
        </>
    );
}

function RemoveButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
    return (
        <button type="button" aria-label={label} disabled={disabled} onClick={onClick}
            className="grid size-5 shrink-0 place-items-center rounded text-base text-zinc-500 hover:bg-red-500/10 hover:text-red-300 disabled:opacity-40">
            ×
        </button>
    );
}

// The Series and Productions a Brand has, or that have no Brand when brand is null, less those staged for removal.
function brandEntries(vocabulary: TagVocabulary, removals: OptionRemovals, brand: string | null, field: "series" | "production") {
    const links = vocabulary.links!;
    return vocabulary[field].filter((name) => {
        const link = field === "series" ? links.series[name] : links.productions[name];
        const brands = link?.brands.filter((value) => !removals.brand.includes(value)) ?? [];
        return (brand ? brands.includes(brand) : !brands.length) && !removals[field].includes(name) &&
            !removals.unlinks?.some((unlink) => unlink.brand === brand && unlink.field === field && unlink.name === name);
    });
}

// Removing a Brand takes its Series and Productions with it. One that also belongs to another Brand stays there.
function brandRemoval(current: OptionRemovals, vocabulary: TagVocabulary, brand: string): OptionRemovals {
    const unlinks = (["series", "production"] as const).flatMap((field) =>
        brandEntries(vocabulary, current, brand, field).map((name) => ({ brand, field, name })));
    return { ...current, brand: [...new Set([...current.brand, brand])], unlinks: [...(current.unlinks ?? []), ...unlinks] };
}

// One Brand at a time, chosen from a dropdown, with its Series and Productions in two fixed lists to clean up.
// "No Brand" lists those that belong to none. Nothing changes until Save.
function BrandOptions({ vocabulary, removals, disabled, onRemoveBrand, onUnlink }: {
    vocabulary: TagVocabulary; removals: OptionRemovals; disabled: boolean;
    onRemoveBrand: (brand: string) => void;
    onUnlink: (brand: string | null, field: "series" | "production", name: string) => void;
}) {
    const brands = vocabulary.brand.filter((value) => !removals.brand.includes(value));
    const unbranded = brandEntries(vocabulary, removals, null, "series").length + brandEntries(vocabulary, removals, null, "production").length > 0;
    const [chosen, setChosen] = useState<string | null>(null);
    const [confirming, setConfirming] = useState<string | null>(null);
    const noBrand = "\u0000none";
    const [open, setOpen] = useState(false);
    const choices = [...brands.map((value) => ({ value, label: value })), ...(unbranded ? [{ value: noBrand, label: "No Brand" }] : [])];
    const brand = chosen === noBrand && unbranded ? null : chosen && brands.includes(chosen) ? chosen : brands[0] ?? null;
    const key = brand ? brandKey(brand) : null;
    const columns = [["series", "Series", brandEntries(vocabulary, removals, brand, "series")],
        ["production", "Productions", brandEntries(vocabulary, removals, brand, "production")]] as const;
    const title = brand ?? "No Brand";
    const control = "h-8 rounded-lg border border-white/10 bg-black/20 px-2 text-xs text-zinc-200 outline-none focus:border-blue-400/50";
    return (
        <section className="mt-6 min-w-0" aria-labelledby="options-brand-title">
            <label id="options-brand-title" htmlFor="options-brand" className="mb-2 block text-xs font-medium text-zinc-400">Brand</label>
            <div className="flex items-center gap-2">
                {/* A menu that drops below the field, unlike the native macOS popup that covers it. */}
                <div className="relative min-w-0 flex-1" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}
                    onKeyDown={(event) => { if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); } }}>
                    <button type="button" id="options-brand" aria-haspopup="listbox" aria-expanded={open} aria-controls="options-brand-list"
                        disabled={disabled || !choices.length} onClick={() => setOpen(!open)}
                        className={`${control} flex w-full items-center justify-between gap-2 text-left hover:bg-white/4 disabled:opacity-40`}>
                        <span className="min-w-0 truncate">{choices.length ? title : "No Brands"}</span>
                        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" className="mr-1 size-4 shrink-0 text-zinc-500" aria-hidden="true"><path d="m5 7 5 5 5-5" strokeWidth="1.5" /></svg>
                    </button>
                    <ul id="options-brand-list" role="listbox" aria-label="Brands" hidden={!open}
                        className="absolute left-0 top-full z-30 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-white/15 bg-[#242a34] p-1 shadow-xl">
                        {choices.map((choice) => (
                            <li key={choice.value} role="option" aria-selected={choice.value === (brand ?? noBrand)}>
                                <button type="button" onClick={() => { setChosen(choice.value); setOpen(false); }}
                                    className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-white/10 ${choice.value === (brand ?? noBrand) ? "text-zinc-100" : "text-zinc-300"}`}>
                                    <span className="min-w-0 truncate">{choice.label}</span>
                                    {choice.value === (brand ?? noBrand) && <span aria-hidden="true" className="text-zinc-400">✓</span>}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
                {brand && <button type="button" disabled={disabled} onClick={() => setConfirming(brand)}
                    className="h-8 shrink-0 rounded-lg border border-red-400/40 bg-red-500/10 px-3 text-xs text-red-200 hover:bg-red-500/20 disabled:opacity-40">Remove Brand…</button>}
            </div>
            <p className="mt-1.5 h-4 text-[11px] text-zinc-500">
                {brand && (key ? <>Key: <span aria-label={`Key for ${brand}`} className="font-mono text-zinc-300">{key}</span></>
                    : <span aria-label={`Key for ${brand}`} className="text-amber-300">No key. Rename it to give it one.</span>)}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3">
                {columns.map(([field, heading, list]) => (
                    <section key={field} className="min-w-0" aria-labelledby={`options-${field}-title`}>
                        <h3 id={`options-${field}-title`} className="mb-2 text-xs font-medium text-zinc-400">{heading}</h3>
                        <ul aria-label={`${title} ${heading}`} className="h-48 overflow-y-auto rounded-lg border border-white/10 bg-black/10 py-1">
                            {list.map((name) => (
                                <li key={name} className="flex items-center gap-2 px-2 py-1.5 text-xs">
                                    <span className="min-w-0 flex-1 truncate text-zinc-300" title={name}>{name}</span>
                                    <RemoveButton label={`Remove ${optionTitles[field]} ${name} from ${title}`} disabled={disabled} onClick={() => onUnlink(brand, field, name)} />
                                </li>
                            ))}
                            {!list.length && <li className="px-3 py-2 text-xs text-zinc-600">No {heading}</li>}
                        </ul>
                    </section>
                ))}
            </div>
            {confirming && <ModalDialog role="alertdialog" titleId="remove-brand-title" title={`Remove ${confirming}?`} busy={false}
                width="w-[min(440px,90vw)]" onCancel={() => setConfirming(null)}>
                <p className="mt-3 text-sm text-zinc-400">Its Series and Productions go with it.</p>
                <p className="mt-1 text-xs text-zinc-500">Nothing changes until you Save.</p>
                <div className="mt-6 flex justify-end gap-3">
                    <button autoFocus type="button" onClick={() => setConfirming(null)} className={secondaryButton}>Cancel</button>
                    <button type="button" onClick={() => { onRemoveBrand(confirming); setConfirming(null); setChosen(null); }}
                        className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500">Remove Brand</button>
                </div>
            </ModalDialog>}
        </section>
    );
}

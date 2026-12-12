import { useCallback, useReducer, useRef } from 'react';
import type { ShotCollection, VideoShot } from '../../shared/shots';
import { clipQueryDataChanged, emptyClipFilters, facetValues, matchesClipFilters } from './clipFilters';
import type { ClipFilters, StatusContext } from './clipFilters';

interface QueryShot {
    shot: VideoShot;
    matches: boolean;
    // The status the query saw. A status filter stays put until Refresh, like the other facets.
    status?: string;
}

interface Worklist<T extends ShotCollection> {
    collection: T;
    filters: ClipFilters;
    queryShots: Map<string, QueryShot>;
}

type Action<T> = { type: 'receive'; collection: T; context?: StatusContext } | { type: 'query'; filters?: ClipFilters; context?: StatusContext };

function queryShot(shot: VideoShot, filters: ClipFilters, context?: StatusContext): QueryShot {
    return { shot, matches: matchesClipFilters(shot, filters, undefined, context), status: facetValues(shot, 'statuses', context)[0] };
}

function indexShots(shots: VideoShot[], filters: ClipFilters, context?: StatusContext) {
    return new Map(shots.map(shot => [shot.id, queryShot(shot, filters, context)]));
}

function worklistReducer<T extends ShotCollection>(state: Worklist<T>, action: Action<T>): Worklist<T> {
    if (action.type === 'query') {
        const filters = action.filters ?? state.filters;
        return { ...state, filters, queryShots: indexShots(state.collection.shots, filters, action.context) };
    }

    const { collection } = action;
    const path = (value: T) => 'libraryPath' in value ? value.libraryPath : undefined;
    const previous = path(state.collection) === path(collection) ? state.queryShots : undefined;
    const queryShots = new Map<string, QueryShot>();
    for (const shot of collection.shots) {
        const saved = previous?.get(shot.id);
        // Refresh query snapshots when another Worker publishes tags, including
        // when the current filter previously hid this shot. Local edits stay staged.
        queryShots.set(shot.id, saved && saved.shot.libraryCommitRevision === shot.libraryCommitRevision
            && JSON.stringify(saved.shot.libraryBaseline?.tags) === JSON.stringify(shot.libraryBaseline?.tags)
            ? saved : queryShot(shot, state.filters, action.context));
    }
    return { ...state, collection, queryShots };
}

export function useClipWorklist<T extends ShotCollection>(initial: T, context?: StatusContext) {
    const latest = useRef(context);
    latest.current = context;
    const [state, dispatch] = useReducer(worklistReducer<T>, initial, collection => {
        const filters = emptyClipFilters();
        return { collection, filters, queryShots: indexShots(collection.shots, filters, context) };
    });
    const receive = useCallback((collection: T) => dispatch({ type: 'receive', collection, context: latest.current }), []);
    const query = useCallback((filters?: ClipFilters) => dispatch({ type: 'query', filters, context: latest.current }), []);
    const { collection, filters, queryShots } = state;
    return {
        collection, filters, receive, query,
        canReapply: collection.shots.some(shot => {
            const previous = queryShots.get(shot.id);
            return previous && (clipQueryDataChanged(previous.shot, shot)
                || (filters.statuses.length > 0 && previous.status !== facetValues(shot, 'statuses', context)[0]));
        }),
        facetShots: [...queryShots.values()].map(row => row.shot),
        visible: { ...collection, shots: collection.shots.filter(shot => queryShots.get(shot.id)?.matches) },
    };
}

begin;

alter table public.gmb_rank_points
add column normalized_results jsonb;

alter table public.gmb_rank_points
add constraint gmb_rank_points_normalized_results_check check (
  normalized_results is null or (
    status in ('ranked', 'not_found') and
    case when jsonb_typeof(normalized_results) = 'object'
      and jsonb_typeof(normalized_results->'organicResults') = 'array'
      then coalesce(normalized_results->>'coverage' in ('prefix', 'complete'), false)
        and jsonb_array_length(normalized_results->'organicResults') <= search_depth
        and octet_length(normalized_results::text) <= 40000
      else false
    end
  )
);

commit;

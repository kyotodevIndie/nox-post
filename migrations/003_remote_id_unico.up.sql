-- Um post da rede só pode ser de um post do canal. Antes de criar o índice, para se já houver duplicata (limpe à mão e rode de novo).
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM (
    SELECT 1 FROM posts WHERE remote_id IS NOT NULL GROUP BY channel_id, remote_id HAVING count(*) > 1
  ) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'há % par(es) de posts com o mesmo remote_id no mesmo canal; resolva antes de criar o índice único', n;
  END IF;
END $$;
CREATE UNIQUE INDEX posts_channel_remote_id_key ON posts (channel_id, remote_id) WHERE remote_id IS NOT NULL;

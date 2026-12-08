-- Kun til regel-testene: fem eksempler på bødelisten.
insert into bk.fine_types (title, description, amount, is_example, sort) values
  ('For sent til morgenmødet',        'Mødet var startet, da du kom.',               20, true, 10),
  ('Glemt kage på sin fødselsdag',     'Fødselaren har kagepligt.',                   50, true, 20),
  ('Telefonen ringede under et møde',  'Lyden skulle have været slået fra.',          10, true, 30),
  ('Tom kaffekande uden at brygge ny', 'Den sidste kop forpligter.',                  10, true, 40),
  ('Ulåst computer',                   'Skærmen stod åben, da du gik fra pladsen.',   25, true, 50);
